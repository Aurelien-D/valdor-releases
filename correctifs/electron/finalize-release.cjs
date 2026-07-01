// Dernière étape de app:publish. electron-builder crée la release en DRAFT (une
// release publiée d'emblée exigerait que le tag existe déjà). MAIS ses deux
// publishers (nsis + portable) entrent parfois en COURSE et créent DEUX releases
// pour le même tag : une complète (avec latest.yml) et une incomplète. Publier
// la mauvaise = feed cassé (latest.yml 404 → aucune mise à jour).
//
// Ce script est donc robuste à la course : parmi les releases du tag, il PUBLIE
// celle qui porte `latest.yml` (la seule exploitable par l'updater) et SUPPRIME
// les doublons. Sans latest.yml nulle part → échec franc (rien à publier).
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { version } = require('../package.json')

const REPO = 'Aurelien-D/valdor-releases'
const tag = `v${version}`

/**
 * Résout gh : PATH (where/which) d'abord, sinon l'emplacement par défaut Windows.
 * Une install via winget/scoop place l'exe ailleurs — le coder en dur laissait la
 * release en DRAFT (invisible pour l'updater) avec un message trompeur.
 */
function resolveGh() {
  const finder = process.platform === 'win32' ? 'where' : 'which'
  const r = spawnSync(finder, ['gh'], { encoding: 'utf8' })
  if (r.status === 0) {
    const first = String(r.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)[0]
    if (first) return first
  }
  const fallback = 'C:\\Program Files\\GitHub CLI\\gh.exe'
  return fs.existsSync(fallback) ? fallback : null
}

const gh = resolveGh()
if (!gh) {
  console.error('GitHub CLI (gh) introuvable. Installe-le (https://cli.github.com) et mets `gh` dans le PATH, puis relance.')
  process.exit(1)
}

/** Lance gh et renvoie le JSON de stdout (sortie franche en cas d'échec). */
function ghJson(args, what) {
  const r = spawnSync(gh, args, { encoding: 'utf8' })
  if (r.error) {
    console.error(`Impossible de lancer gh (${r.error.code ?? r.error.message}) — ${what}.`)
    process.exit(1)
  }
  if (r.status !== 0) {
    console.error(`gh a échoué (${r.status}) — ${what} :\n${r.stderr || ''}`)
    process.exit(1)
  }
  try {
    return JSON.parse(r.stdout || 'null')
  } catch {
    console.error(`Réponse gh illisible — ${what}.`)
    process.exit(1)
  }
}

// Toutes les releases portant ce tag (la course peut en avoir créé plusieurs).
const releases = (ghJson(['api', `repos/${REPO}/releases`, '--paginate'], 'liste des releases') || []).filter((r) => r.tag_name === tag)
if (!releases.length) {
  console.error(`Aucune release ${tag} dans ${REPO} — electron-builder a-t-il bien publié ?`)
  process.exit(1)
}

// La seule exploitable par l'updater est celle qui porte latest.yml.
const complete = releases.find((r) => (r.assets || []).some((a) => a.name === 'latest.yml'))
if (!complete) {
  console.error(`Aucune release ${tag} ne porte latest.yml — feed inexploitable, publication refusée.`)
  process.exit(1)
}

// Supprime les doublons (même tag, autre id) — y compris une éventuelle publiée
// incomplète qui détournerait le feed.
for (const r of releases) {
  if (r.id !== complete.id) {
    const d = spawnSync(gh, ['api', '-X', 'DELETE', `repos/${REPO}/releases/${r.id}`], { stdio: 'inherit' })
    if (d.status === 0) console.log(`-> doublon supprimé (id=${r.id}, draft=${r.draft})`)
    else console.warn(`Avertissement : doublon id=${r.id} non supprimé.`)
  }
}

// ---- Mises à jour DIFFÉRENTIELLES : le .blockmap doit accompagner l'exe. ----
// Sans lui, electron-updater retélécharge l'installeur COMPLET (~150 Mo) à
// chaque version au lieu des seuls blocs modifiés (quelques Mo). electron-builder
// le génère toujours pour NSIS ; s'il n'a pas survécu à la course des publishers,
// on le repêche depuis release/ (où copy-artifacts.cjs l'a copié). Aucun blockmap
// nulle part → publication refusée, comme pour latest.yml.
const assetNames = new Set((complete.assets || []).map((a) => a.name))
const relDir = path.join(__dirname, '..', 'release')
let localBlockmaps = []
try {
  localBlockmaps = fs.readdirSync(relDir).filter((f) => f.endsWith('.blockmap') && f.includes(version))
} catch {
  /* release/ absent — on ne peut compter que sur les assets déjà en ligne */
}
if (![...assetNames].some((n) => n.endsWith('.blockmap')) && !localBlockmaps.length) {
  console.error(`Aucun .blockmap ${version} (ni dans la release, ni dans release/) : chaque mise à jour retéléchargerait ~150 Mo. Publication refusée — relance le build complet.`)
  process.exit(1)
}
for (const bm of localBlockmaps) {
  if (assetNames.has(bm)) continue
  // `gh release upload` retrouve aussi une release DRAFT par son tag.
  const up = spawnSync(gh, ['release', 'upload', tag, path.join(relDir, bm), '--repo', REPO, '--clobber'], { stdio: 'inherit' })
  if (up.status !== 0) {
    console.error(`Échec de l'upload de ${bm} — publication refusée (mises à jour différentielles impossibles sans lui).`)
    process.exit(1)
  }
  console.log(`-> ${bm} uploadé (mises à jour différentielles actives)`)
}

// Publie la complète (no-op si elle l'était déjà). Le tag est créé/réutilisé ici.
if (complete.draft) {
  ghJson(['api', '-X', 'PATCH', `repos/${REPO}/releases/${complete.id}`, '-F', 'draft=false'], 'publication de la release complète')
}
console.log(`-> release ${tag} publiée et consolidée (visible par l'auto-update)`)
