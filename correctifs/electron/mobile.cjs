/* ============ VALDOR — SERVEUR MOBILE (données du PC via Tailscale) ============ */
// Sert l'app buildée (dist/) + une API JSON adossée à la MÊME SQLite que le bureau, pour que le
// TÉLÉPHONE (PWA) atteigne ton Valdor de bureau via TAILSCALE. Zéro dépendance (node:http), comme
// le serveur MCP et l'updater (le runtime packagé n'embarque aucun node_module).
//
// SÉCURITÉ « Tailscale seul » : on BIND uniquement sur l'IP Tailscale (CGNAT 100.64.0.0/10) → le
// serveur n'est joignable QUE depuis ton tailnet, jamais le wifi public/LAN. En défense de plus,
// l'en-tête Host doit correspondre à cette IP (anti-DNS-rebinding). Pas de jeton (choix utilisateur).
//
// handleApi est PURE modulo le délégué `db` (= fonctions de electron/db.cjs) → testée par
// scripts/test-logic.mjs sans Electron ni réseau.

const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const BODY_LIMIT = 8 * 1024 * 1024 // 8 Mo (autorise un import de collection complet)
const ENTITY_NAMES = new Set(['notes', 'tasks', 'reminders', 'projects'])
// MÊME allowlist que l'IPC bureau (secret:set, main.cjs) : googleRefreshToken
// n'est écrit QUE par google.cjs (main) — un client mobile/local ne doit pas
// pouvoir l'écraser (substitution de compte / déni de connexion).
const SECRET_WRITABLE = new Set(['openaiKey', 'googleClientId', 'googleClientSecret'])
// Plafond de connexions SSE simultanées : évite l'accumulation de sockets
// zombies (onglets fantômes, reconnexions agressives) sur un serveur sans état.
const SSE_MAX_CLIENTS = 16

/** Première IPv4 Tailscale (CGNAT 100.64.0.0/10) de la machine, ou null si Tailscale est absent. */
function tailscaleIp() {
  const ifaces = os.networkInterfaces()
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue
      const m = /^100\.(\d+)\./.exec(ni.address)
      if (m) {
        const octet = Number(m[1])
        if (octet >= 64 && octet <= 127) return ni.address
      }
    }
  }
  return null
}

const json = (status, obj) => ({ status, type: 'application/json', body: JSON.stringify(obj) })

/**
 * Routeur de l'API de données (chemins sous /api/). PURE modulo `db`.
 * Retourne { status, type?, body? }. Reflète les méthodes du bridge desktop :
 *   GET  /api/boot                      → snapshot complet { kv, collections, secrets, oneDrive }
 *   GET  /api/search?q=…                → ids de notes (FTS), meilleurs d'abord
 *   PUT  /api/kv/<key>          (corps) → écrit un scalaire kv
 *   DELETE /api/kv/<key>               → supprime un scalaire kv
 *   PUT  /api/entity/<name>/<id> (corps)→ écrit une entité (json)
 *   DELETE /api/entity/<name>/<id>     → supprime une entité
 *   POST /api/collection/<name> (corps)→ remplace toute une collection (tableau de json)
 */
async function handleApi(method, rawUrl, bodyText, db) {
  const u = new URL(rawUrl, 'http://x')
  const seg = u.pathname.split('/').filter(Boolean).slice(1) // après 'api'

  if (method === 'GET' && seg[0] === 'boot' && seg.length === 1) return json(200, db.boot())

  if (method === 'GET' && seg[0] === 'search' && seg.length === 1) {
    return json(200, await db.searchNotes(u.searchParams.get('q') || ''))
  }

  if (seg[0] === 'kv' && seg.length === 2) {
    const key = decodeURIComponent(seg[1])
    if (method === 'PUT') { db.kvSet(key, bodyText); return { status: 204 } }
    if (method === 'DELETE') { db.kvDel(key); return { status: 204 } }
  }

  // secret : PUT /api/secret/<name> (ex. openaiKey modifiée depuis le téléphone ; lecture = /api/boot).
  // Borné à l'allowlist SECRET_WRITABLE — jamais googleRefreshToken ni un nom arbitraire.
  if (method === 'PUT' && seg[0] === 'secret' && seg.length === 2) {
    const name = decodeURIComponent(seg[1])
    if (!SECRET_WRITABLE.has(name)) return json(403, { error: 'secret non modifiable' })
    db.secretSet(name, bodyText)
    return { status: 204 }
  }

  if (seg[0] === 'entity' && seg.length === 3) {
    const name = seg[1]
    const id = decodeURIComponent(seg[2])
    if (!ENTITY_NAMES.has(name)) return json(404, { error: 'collection inconnue' })
    if (method === 'PUT') { db.putEntity(name, id, bodyText); return { status: 204 } }
    if (method === 'DELETE') { db.deleteEntity(name, id); return { status: 204 } }
  }

  if (method === 'POST' && seg[0] === 'collection' && seg.length === 2) {
    const name = seg[1]
    if (!ENTITY_NAMES.has(name)) return json(404, { error: 'collection inconnue' })
    let arr
    try { arr = JSON.parse(bodyText) } catch { return json(400, { error: 'JSON invalide' }) }
    if (!Array.isArray(arr)) return json(400, { error: 'tableau attendu' })
    return json(200, { n: await db.replaceCollection(name, arr.map(String)) })
  }

  return json(404, { error: 'route inconnue' })
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream',
  '.webmanifest': 'application/manifest+json', '.map': 'application/json',
}

/** Injecte le drapeau « mode distant » dans index.html (lu par le renderer pour basculer le store). */
function injectRemoteFlag(html) {
  const s = html.toString('utf8')
  if (s.includes('__VALDOR_REMOTE__')) return s
  return s.replace('</head>', '<script>window.__VALDOR_REMOTE__=true</script></head>')
}

/** Sert un fichier statique de dist/ (anti-traversal) ; repli SPA sur index.html. */
function serveStatic(distDir, urlPath, res) {
  let rel = decodeURIComponent(urlPath.split('?')[0])
  if (rel === '/' || rel === '') rel = '/index.html'
  const full = path.normalize(path.join(distDir, rel))
  if (full !== distDir && !full.startsWith(distDir + path.sep)) { res.writeHead(403).end(); return }
  fs.readFile(full, (err, data) => {
    if (err) {
      fs.readFile(path.join(distDir, 'index.html'), (e2, html) => {
        if (e2) { res.writeHead(404).end(); return }
        res.writeHead(200, { 'Content-Type': MIME['.html'] }).end(injectRemoteFlag(html))
      })
      return
    }
    const ext = path.extname(full).toLowerCase()
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
    res.end(ext === '.html' ? injectRemoteFlag(data) : data)
  })
}

/** Un chemin /api mutant (entité/collection) → on notifie les autres clients (synchro live). */
function isMutation(method, urlPath) {
  const p = urlPath.split('?')[0]
  if ((method === 'PUT' || method === 'DELETE') && p.startsWith('/api/entity/')) return true
  if (method === 'POST' && p.startsWith('/api/collection/')) return true
  return false
}

/** Hôte autorisé : IP Tailscale, loopback, ou un nom MagicDNS *.ts.net (cas Tailscale Serve / HTTPS). */
function hostAllowed(rawHost, ip) {
  const host = String(rawHost || '').split(':')[0].toLowerCase()
  // Host ABSENT (client HTTP/1.0 artisanal) : refusé — toute la garde
  // anti-DNS-rebinding repose sur cet en-tête, un vide la contournerait.
  if (!host) return false
  return host === ip || host === 'localhost' || host === '127.0.0.1' || host.endsWith('.ts.net')
}

/**
 * Démarre le serveur sur l'IP Tailscale (accès direct http://100.x) ET sur 127.0.0.1 (cible de
 * `tailscale serve`, qui ajoute le HTTPS → contexte sécurisé → micro/voix dispo sur mobile). Pas de
 * mode à choisir : les deux fonctionnent. `onError` reçoit les erreurs (Tailscale absent, port pris…).
 * `onMutation()` est appelé après une écriture réussie (→ synchro bureau + autres téléphones).
 * Retourne { ip, broadcast, close } ou null. SYNCHRO LIVE : GET /api/events = flux SSE.
 */
function createMobileServer({ port, distDir, db, onMutation, onError }) {
  const ip = tailscaleIp()
  if (!ip) {
    onError?.(new Error('Tailscale introuvable — installe/lance Tailscale sur ce PC puis réessaie.'))
    return null
  }
  const sseClients = new Set()
  const broadcast = () => {
    for (const r of sseClients) {
      try {
        r.write('data: changed\n\n')
      } catch {
        sseClients.delete(r)
      }
    }
  }
  const handler = (req, res) => {
    if (!hostAllowed(req.headers.host, ip)) { res.writeHead(403).end(); return }
    const urlPath = String(req.url || '/')
    const bare = urlPath.split('?')[0]
    // Flux d'évènements (SSE) : le téléphone s'y abonne pour la synchro temps réel.
    if (req.method === 'GET' && bare === '/api/events') {
      if (sseClients.size >= SSE_MAX_CLIENTS) { res.writeHead(503).end(); return }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
      res.write(': ok\n\n')
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }
    if (bare.startsWith('/api/')) {
      let body = ''
      let dropped = false
      req.on('data', (chunk) => {
        body += chunk
        if (body.length > BODY_LIMIT && !dropped) { dropped = true; res.writeHead(413).end(); req.destroy() }
      })
      req.on('end', () => {
        if (dropped) return
        Promise.resolve(handleApi(req.method, urlPath, body, db))
          .then((r) => {
            res.writeHead(r.status, r.body ? { 'Content-Type': r.type || 'application/json' } : {})
            res.end(r.body || '')
            if (r.status < 300 && isMutation(req.method, urlPath)) onMutation?.()
          })
          .catch(() => { res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'erreur serveur' })) })
      })
      return
    }
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    serveStatic(distDir, urlPath, res)
  }
  // Double écoute : IP Tailscale (accès direct) + loopback (pour `tailscale serve` → HTTPS).
  const servers = []
  for (const host of [ip, '127.0.0.1']) {
    const s = http.createServer(handler)
    s.on('error', (e) => onError?.(e))
    s.listen(port, host)
    servers.push(s)
  }
  const close = () => {
    for (const s of servers) {
      try {
        s.close()
      } catch {
        /* déjà fermé */
      }
    }
  }
  return { ip, broadcast, close }
}

module.exports = { tailscaleIp, handleApi, injectRemoteFlag, isMutation, hostAllowed, createMobileServer }
