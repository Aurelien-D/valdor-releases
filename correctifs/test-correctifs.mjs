// Tests des correctifs (sans Electron) : mobile.cjs (pur) + logique realCanonical/underRoot.
// À lancer depuis la RACINE du dépôt source (patch appliqué) : node correctifs/test-correctifs.mjs
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
const require = createRequire(path.join(process.cwd(), '_'))
const mobile = require('./electron/mobile.cjs')

let n = 0
const t = async (name, fn) => { await fn(); n++; console.log('ok -', name) }

// ---- hostAllowed : Host vide refusé, cas légitimes conservés ----
await t('hostAllowed refuse un Host vide', () => assert.equal(mobile.hostAllowed('', '100.64.1.2'), false))
await t('hostAllowed refuse un Host absent', () => assert.equal(mobile.hostAllowed(undefined, '100.64.1.2'), false))
await t('hostAllowed accepte IP tailscale', () => assert.equal(mobile.hostAllowed('100.64.1.2:6179', '100.64.1.2'), true))
await t('hostAllowed accepte localhost', () => assert.equal(mobile.hostAllowed('localhost:6179', '100.64.1.2'), true))
await t('hostAllowed accepte MagicDNS', () => assert.equal(mobile.hostAllowed('pc.tail1234.ts.net', '100.64.1.2'), true))
await t('hostAllowed refuse un domaine externe (rebinding)', () => assert.equal(mobile.hostAllowed('evil.example.com', '100.64.1.2'), false))

// ---- handleApi : allowlist des secrets ----
const calls = []
const fakeDb = {
  boot: () => ({ kv: {}, collections: {}, secrets: { openaiKey: 'sk-x' } }),
  searchNotes: () => [],
  kvSet: (...a) => calls.push(['kvSet', ...a]),
  kvDel: (...a) => calls.push(['kvDel', ...a]),
  secretSet: (...a) => calls.push(['secretSet', ...a]),
  putEntity: (...a) => calls.push(['putEntity', ...a]),
  deleteEntity: (...a) => calls.push(['deleteEntity', ...a]),
  replaceCollection: () => 0,
}
const api = (m, u, b) => mobile.handleApi(m, u, b, fakeDb)

await t('PUT /api/secret/openaiKey accepté (204)', async () => {
  const r = await api('PUT', '/api/secret/openaiKey', 'sk-new')
  assert.equal(r.status, 204)
  assert.deepEqual(calls.pop(), ['secretSet', 'openaiKey', 'sk-new'])
})
await t('PUT /api/secret/googleRefreshToken REFUSÉ (403, aucun write)', async () => {
  const before = calls.length
  const r = await api('PUT', '/api/secret/googleRefreshToken', 'stolen')
  assert.equal(r.status, 403)
  assert.equal(calls.length, before)
})
await t('PUT /api/secret/nimportequoi REFUSÉ (403)', async () => {
  const r = await api('PUT', '/api/secret/xyz', 'v')
  assert.equal(r.status, 403)
})
await t('routes entité/kv inchangées', async () => {
  assert.equal((await api('PUT', '/api/kv/theme', 'dark')).status, 204)
  assert.equal((await api('PUT', '/api/entity/notes/abc', '{"id":"abc"}')).status, 204)
  assert.equal((await api('GET', '/api/boot', '')).status, 200)
  assert.equal((await api('GET', '/api/route-inconnue', '')).status, 404)
})

// ---- realCanonical/underRoot : réimplémentation identique à main.cjs (main require electron),
// vérifiée ici sur un vrai système de fichiers avec symlink. ----
const realCanonical = (p) => {
  let base = path.resolve(p)
  let rest = ''
  for (;;) {
    try {
      return path.join(fs.realpathSync(base), rest)
    } catch {
      const parent = path.dirname(base)
      if (parent === base) return path.join(base, rest)
      rest = rest ? path.join(path.basename(base), rest) : path.basename(base)
      base = parent
    }
  }
}
const underRoot = (p, roots) => {
  let real
  try { real = realCanonical(p) } catch { return false }
  const low = real.toLowerCase()
  return roots.some((r) => {
    let rr
    try { rr = realCanonical(r).toLowerCase() } catch { return false }
    return low === rr || low.startsWith(rr.endsWith(path.sep) ? rr : rr + path.sep)
  })
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'valdor-test-'))
const rootDir = path.join(tmp, 'Documents')
const outside = path.join(tmp, 'Secret')
fs.mkdirSync(rootDir); fs.mkdirSync(outside)
fs.writeFileSync(path.join(outside, 'cle.txt'), 'x')
fs.symlinkSync(outside, path.join(rootDir, 'lien'))

await t('fichier normal sous racine → accepté', () => assert.equal(underRoot(path.join(rootDir, 'a.txt'), [rootDir]), true))
await t('fichier hors racine → refusé', () => assert.equal(underRoot(path.join(outside, 'cle.txt'), [rootDir]), false))
await t('ÉVASION PAR SYMLINK → refusée (le correctif)', () => assert.equal(underRoot(path.join(rootDir, 'lien', 'cle.txt'), [rootDir]), false))
await t('cible inexistante sous racine (write_file) → acceptée', () => assert.equal(underRoot(path.join(rootDir, 'nouveau', 'doc.txt'), [rootDir]), true))
await t('traversée ../ → refusée', () => assert.equal(underRoot(path.join(rootDir, '..', 'Secret', 'cle.txt'), [rootDir]), false))

// Ancien comportement (path.resolve seul) laissait passer le symlink — preuve que le correctif change bien la donne :
const oldUnderRoot = (p, roots) => {
  const low = path.resolve(p).toLowerCase()
  return roots.some((r) => { const rr = path.resolve(r).toLowerCase(); return low === rr || low.startsWith(rr + path.sep) })
}
await t("l'ancien code laissait passer l'évasion par symlink (régression couverte)", () =>
  assert.equal(oldUnderRoot(path.join(rootDir, 'lien', 'cle.txt'), [rootDir]), true))

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${n} tests OK`)
