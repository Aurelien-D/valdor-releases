/* ============ VALDOR — BASE SQLITE (processus principal) ============ */
// La base vit dans le MAIN process : le renderer reste sandboxé et ne voit
// la donnée qu'à travers l'IPC (preload mince). Schéma v2 :
//   kv(key, value)                       — scalaires (thème, prénom, réglages…)
//   notes/tasks/reminders(id, json)      — UNE ligne par entité (fini la
//                                          réécriture du corpus à chaque frappe)
//   notes_fts(id, title, body)           — FTS5 unicode61 remove_diacritics=2 :
//                                          recherche insensible aux accents
//   audio(id, mime, data)                — blobs des mémos vocaux
// La clé OpenAI est chiffrée via safeStorage (DPAPI) — plus jamais en clair
// dans la base ni dans ses snapshots.

const path = require('node:path')
const fs = require('node:fs')
const { DatabaseSync } = require('node:sqlite')
const { safeStorage } = require('electron')

const SECRET_PREFIX = '__secret_'
const ENTITY_TABLES = ['notes', 'tasks', 'reminders', 'projects']

let db = null
let dir = null
let stmts = null
// Les embeddings vivent dans une base SIDECAR (embeddings.db) : ~6 Ko par
// chunk, entièrement régénérable pour quelques centimes — l'embarquer dans
// les 28 snapshots quotidiens + OneDrive gonflerait chaque sauvegarde pour
// rien. La réconciliation par hash au boot (côté renderer) reconstruit tout
// écart après restauration/import.
let embDb = null
let embStmts = null

function backupsDir() {
  return path.join(dir, 'backups')
}

/** Inspecte un snapshot : intègre (quick_check) ? non-vide (tâches/notes/rappels) ? */
function inspectSnapshot(p) {
  try {
    const s = new DatabaseSync(p, { readOnly: true })
    let ok = false
    let hasData = false
    try {
      const chk = s.prepare('PRAGMA quick_check').get()
      ok = chk ? String(Object.values(chk)[0]).toLowerCase() === 'ok' : false
      if (ok) {
        let n = 0
        for (const t of ['tasks', 'notes', 'reminders']) {
          try {
            n += s.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c
          } catch {
            /* table absente d'un vieux snapshot */
          }
        }
        hasData = n > 0
      }
    } catch {
      ok = false
    }
    s.close()
    return { ok, hasData }
  } catch {
    return { ok: false, hasData: false }
  }
}

/**
 * Meilleur snapshot pour restaurer après corruption : le PLUS RÉCENT à la fois
 * intègre ET non-vide ; à défaut, le plus récent intègre (même vide) ; sinon null.
 * On ne restaure JAMAIS un snapshot corrompu (il re-corromprait la base), ni — si
 * un meilleur existe — un snapshot vidé par un incident (qui perdrait les données).
 */
function bestRestoreSnapshot() {
  let files = []
  try {
    files = fs
      .readdirSync(backupsDir())
      .filter((f) => f.startsWith('valdor-') && f.endsWith('.db'))
      .sort()
      .reverse()
  } catch {
    return null
  }
  let firstValid = null
  for (const f of files) {
    const p = path.join(backupsDir(), f)
    const { ok, hasData } = inspectSnapshot(p)
    if (ok && hasData) return p
    if (ok && !firstValid) firstValid = p
  }
  return firstValid
}

/**
 * Purge des copies de base corrompue (valdor.db.corrompue-<ts>) : chacune est
 * une copie COMPLÈTE des données (notes + secret chiffré) mise de côté lors
 * d'une restauration. Elles s'accumulaient indéfiniment dans %APPDATA% ; on
 * garde les 2 plus récentes (post-mortem) et on supprime les plus anciennes —
 * symétrique de la rotation à 14 j des snapshots.
 */
function pruneCorruptCopies() {
  try {
    const prefix = 'valdor.db.corrompue-'
    const all = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(prefix))
      .sort()
    for (const f of all.slice(0, Math.max(0, all.length - 2))) {
      try {
        fs.rmSync(path.join(dir, f), { force: true })
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * Open + migrate. On corruption, restores the latest snapshot (the previous
 * behaviour was a silent empty restart — unacceptable for years of notes).
 * Returns { restoredFrom } so the UI can tell the user what happened.
 */
function init(userDataDir) {
  dir = userDataDir
  fs.mkdirSync(dir, { recursive: true })
  const dbPath = path.join(dir, 'valdor.db')

  let restoredFrom = null
  const open = () => {
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    const check = db.prepare('PRAGMA quick_check').get()
    const verdict = check ? Object.values(check)[0] : 'ok'
    if (String(verdict).toLowerCase() !== 'ok') throw new Error(`quick_check: ${verdict}`)
  }
  try {
    open()
  } catch {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
    const dropSidecars = () => {
      for (const suffix of ['-wal', '-shm']) {
        try {
          fs.rmSync(dbPath + suffix, { force: true })
        } catch {
          /* ignore */
        }
      }
    }
    const snap = bestRestoreSnapshot()
    if (snap) {
      const broken = `${dbPath}.corrompue-${Date.now()}`
      try {
        fs.renameSync(dbPath, broken)
      } catch {
        /* ignore */
      }
      dropSidecars()
      fs.copyFileSync(snap, dbPath)
      restoredFrom = path.basename(snap)
      open()
    } else {
      // No snapshot to fall back on: start fresh rather than crash-loop.
      // The stale -wal/-shm must go too, or the fresh file inherits them.
      try {
        fs.rmSync(dbPath, { force: true })
      } catch {
        /* ignore */
      }
      dropSidecars()
      open()
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reminders (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audio (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(id UNINDEXED, title, body, tokenize="unicode61 remove_diacritics 2");
  `)

  stmts = {
    kvGet: db.prepare('SELECT value FROM kv WHERE key = ?'),
    kvSet: db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    kvDel: db.prepare('DELETE FROM kv WHERE key = ?'),
    kvAll: db.prepare('SELECT key, value FROM kv'),
    ftsDel: db.prepare('DELETE FROM notes_fts WHERE id = ?'),
    ftsPut: db.prepare('INSERT INTO notes_fts (id, title, body) VALUES (?, ?, ?)'),
    ftsSearch: db.prepare('SELECT id FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rank LIMIT ?'),
    auGet: db.prepare('SELECT mime, data FROM audio WHERE id = ?'),
    auSet: db.prepare('INSERT INTO audio (id, mime, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET mime = excluded.mime, data = excluded.data'),
    auDel: db.prepare('DELETE FROM audio WHERE id = ?'),
  }
  for (const t of ENTITY_TABLES) {
    stmts[`${t}Put`] = db.prepare(`INSERT INTO ${t} (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json`)
    stmts[`${t}Del`] = db.prepare(`DELETE FROM ${t} WHERE id = ?`)
    stmts[`${t}All`] = db.prepare(`SELECT json FROM ${t}`)
  }

  migrateLegacyCollections()
  migratePlaintextKey()
  scrubSnapshotsOnce()
  gcOrphanAudio()
  pruneCorruptCopies()
  initEmbeddings()
  return { restoredFrom, dbPath }
}

/** Ouvre (ou recrée — son contenu est régénérable) la base sidecar des embeddings. */
function initEmbeddings() {
  const p = path.join(dir, 'embeddings.db')
  const open = () => {
    embDb = new DatabaseSync(p)
    embDb.exec('PRAGMA journal_mode = WAL')
    embDb.exec(`
      CREATE TABLE IF NOT EXISTS embeddings (
        id TEXT PRIMARY KEY, refId TEXT NOT NULL, idx INTEGER NOT NULL,
        hash TEXT NOT NULL, text TEXT NOT NULL, vector BLOB NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS emb_ref ON embeddings(refId);
    `)
    embStmts = {
      del: embDb.prepare('DELETE FROM embeddings WHERE refId = ?'),
      put: embDb.prepare('INSERT INTO embeddings (id, refId, idx, hash, text, vector, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      all: embDb.prepare('SELECT id, refId, idx, hash, text, vector FROM embeddings ORDER BY refId, idx'),
      refs: embDb.prepare('SELECT DISTINCT refId FROM embeddings'),
    }
  }
  try {
    open()
  } catch {
    // Sidecar corrompu : on repart de zéro, la réconciliation ré-embeddera.
    try {
      embDb?.close()
    } catch {
      /* ignore */
    }
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.rmSync(p + suffix, { force: true })
      } catch {
        /* ignore */
      }
    }
    try {
      open()
    } catch {
      embDb = null
      embStmts = null
    }
  }
}

/** Remplacement transactionnel de tous les chunks d'une note — jamais d'état mi-ancien mi-nouveau. */
function embPutRef(refId, chunks) {
  if (!embStmts) return false
  embDb.exec('BEGIN')
  try {
    embStmts.del.run(String(refId))
    for (const c of chunks) {
      embStmts.put.run(String(c.id), String(refId), Number(c.idx), String(c.hash), String(c.text), Buffer.from(c.vector), String(c.updatedAt))
    }
    embDb.exec('COMMIT')
    return true
  } catch (e) {
    embDb.exec('ROLLBACK')
    throw e
  }
}

function embDeleteRef(refId) {
  if (!embStmts) return
  embStmts.del.run(String(refId))
}

function embAll() {
  if (!embStmts) return []
  return embStmts.all.all().map((r) => ({ id: r.id, refId: r.refId, idx: r.idx, hash: r.hash, text: r.text, vector: r.vector }))
}

/** GC de boot : supprime les refId qui ne correspondent plus à aucune note vivante. */
function embGc(validRefIds) {
  if (!embStmts) return 0
  const valid = new Set(validRefIds.map(String))
  let n = 0
  for (const row of embStmts.refs.all()) {
    if (!valid.has(row.refId)) {
      embStmts.del.run(row.refId)
      n++
    }
  }
  return n
}

/** v1 stored whole collections as JSON arrays in kv — explode them into entity rows. */
function migrateLegacyCollections() {
  for (const t of ENTITY_TABLES) {
    const row = stmts.kvGet.get(t)
    if (!row) continue
    let arr = null
    try {
      arr = JSON.parse(row.value)
    } catch {
      // Unreadable legacy blob: NEVER destroy it — park it under a rescue key
      // so the data stays hand-recoverable, and move on.
      stmts.kvSet.run(`__legacy_corrompu_${t}`, row.value)
      stmts.kvDel.run(t)
      continue
    }
    // Atomic per collection: a crash mid-loop must not leave half-migrated
    // rows next to a legacy blob that would be replayed over later edits.
    db.exec('BEGIN')
    try {
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (item && typeof item.id === 'string') putEntity(t, item.id, JSON.stringify(item))
        }
      }
      stmts.kvDel.run(t)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
}

/** v1 stored the OpenAI key in clear text inside kv('settings'). */
function migratePlaintextKey() {
  const row = stmts.kvGet.get('settings')
  if (!row) return
  try {
    const s = JSON.parse(row.value)
    if (s && typeof s.openaiKey === 'string' && s.openaiKey) {
      secretSet('openaiKey', s.openaiKey)
      delete s.openaiKey
      stmts.kvSet.run('settings', JSON.stringify(s))
      scrubPlaintextRemnants()
    }
  } catch {
    /* ignore */
  }
}

/**
 * The key may have been migrated by an EARLIER launch while v1 snapshots kept
 * it in clear text — so the snapshot scrub must not depend on the live-DB
 * migration happening in this run. One-shot, marked in kv; retried next boot
 * if it failed.
 */
function scrubSnapshotsOnce() {
  try {
    if (stmts.kvGet.get('snapshotsScrubbed')) return
    scrubPlaintextRemnants()
    stmts.kvSet.run('snapshotsScrubbed', JSON.stringify(true))
  } catch {
    /* retried next boot */
  }
}

/**
 * After moving the key out of kv('settings'): purge the freed pages of the
 * live DB (checkpoint + VACUUM) and rewrite the v1 snapshots that still carry
 * the key in clear text. Best-effort — a locked snapshot is skipped.
 */
function scrubPlaintextRemnants() {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    db.exec('VACUUM')
  } catch {
    /* ignore */
  }
  let snaps = []
  try {
    snaps = fs
      .readdirSync(backupsDir())
      .filter((f) => f.startsWith('valdor-') && f.endsWith('.db'))
      .map((f) => path.join(backupsDir(), f))
  } catch {
    return
  }
  for (const snap of snaps) {
    try {
      const s = new DatabaseSync(snap)
      const row = s.prepare("SELECT value FROM kv WHERE key = 'settings'").get()
      if (row) {
        const parsed = JSON.parse(row.value)
        if (parsed && typeof parsed.openaiKey === 'string' && parsed.openaiKey) {
          delete parsed.openaiKey
          s.prepare("UPDATE kv SET value = ? WHERE key = 'settings'").run(JSON.stringify(parsed))
          s.exec('VACUUM')
        }
      }
      s.close()
    } catch {
      /* snapshot busy/unreadable — leave it to the 14-day rotation */
    }
  }
}

/** Drop audio rows no note references any more (deleted notes, failed imports…). */
function gcOrphanAudio() {
  try {
    const referenced = new Set()
    for (const r of stmts.notesAll.all()) {
      try {
        for (const rec of JSON.parse(r.json)?.recordings ?? []) {
          if (rec && typeof rec.id === 'string') referenced.add(rec.id)
        }
      } catch {
        /* ignore */
      }
    }
    const ids = db.prepare('SELECT id FROM audio').all().map((r) => r.id)
    for (const id of ids) {
      if (!referenced.has(id)) stmts.auDel.run(id)
    }
  } catch {
    /* ignore */
  }
}

/** Replace a whole collection atomically (JSON import). Returns the row count. */
function replaceCollection(table, jsons) {
  if (!ENTITY_TABLES.includes(table)) return 0
  db.exec('BEGIN')
  try {
    db.exec(`DELETE FROM ${table}`)
    if (table === 'notes') db.exec('DELETE FROM notes_fts')
    let n = 0
    for (const json of jsons) {
      try {
        const id = JSON.parse(json)?.id
        if (typeof id === 'string') {
          putEntity(table, id, json)
          n++
        }
      } catch {
        /* skip unreadable item */
      }
    }
    db.exec('COMMIT')
    if (table === 'notes') {
      gcOrphanAudio()
      // Symétrie avec notes_fts : après un import, des refId identiques portent
      // un autre contenu — des vecteurs périmés mentiraient en silence aux
      // fonctions locales (notes liées, « Par le sens »). On purge ; la
      // réconciliation au boot reconstruira.
      try {
        if (embStmts) embDb.exec('DELETE FROM embeddings')
      } catch {
        /* sidecar absent — rien à purger */
      }
    }
    return n
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

// ---- kv ----
function kvSet(key, value) {
  stmts.kvSet.run(String(key), String(value))
}
/** Lecture brute d'un scalaire (le main en a besoin pour l'updater : owner GitHub). */
function kvGetRaw(key) {
  const row = stmts.kvGet.get(String(key))
  return row ? row.value : null
}
function kvDel(key) {
  stmts.kvDel.run(String(key))
}

// ---- secrets (safeStorage/DPAPI only — no clear-text fallback) ----
/** Returns false when encryption is unavailable: better no stored key than a clear one in every snapshot. */
function secretSet(name, value) {
  const key = SECRET_PREFIX + name
  if (!value) {
    stmts.kvDel.run(key)
    return true
  }
  if (!safeStorage.isEncryptionAvailable()) return false
  stmts.kvSet.run(key, safeStorage.encryptString(value).toString('base64'))
  return true
}
function secretGet(name) {
  const row = stmts.kvGet.get(SECRET_PREFIX + name)
  if (!row) return ''
  try {
    // Legacy 'b64:' fallback values stay readable, but are never written any more.
    if (row.value.startsWith('b64:')) return Buffer.from(row.value.slice(4), 'base64').toString('utf8')
    return safeStorage.decryptString(Buffer.from(row.value, 'base64'))
  } catch {
    return ''
  }
}

// ---- entities ----
function putEntity(table, id, json) {
  if (!ENTITY_TABLES.includes(table)) return
  stmts[`${table}Put`].run(String(id), String(json))
  if (table === 'notes') {
    stmts.ftsDel.run(String(id))
    try {
      const n = JSON.parse(json)
      stmts.ftsPut.run(String(id), String(n.title ?? ''), String(n.body ?? '') + ' ' + String(n.tag ?? ''))
    } catch {
      /* unindexable note stays searchable in-memory */
    }
  }
}
function deleteEntity(table, id) {
  if (!ENTITY_TABLES.includes(table)) return
  stmts[`${table}Del`].run(String(id))
  if (table === 'notes') stmts.ftsDel.run(String(id))
}

/** Accent-insensitive ranked note search. Returns ids, best first. */
function searchNotes(query, limit = 12) {
  const tokens = String(query)
    .split(/\s+/)
    .map((t) => t.replace(/["*]/g, ''))
    .filter(Boolean)
  if (!tokens.length) return []
  const match = tokens.map((t) => `"${t}"*`).join(' ')
  try {
    return stmts.ftsSearch.all(match, limit).map((r) => r.id)
  } catch {
    return []
  }
}

// ---- boot payload (single sync read at renderer startup) ----
function boot() {
  const kv = {}
  for (const row of stmts.kvAll.all()) {
    if (!row.key.startsWith(SECRET_PREFIX)) kv[row.key] = row.value
  }
  const collections = {}
  for (const t of ENTITY_TABLES) {
    collections[t] = stmts[`${t}All`].all().map((r) => r.json)
  }
  // oneDrive : chemin de copie hors-machine s'il est détecté (null sinon) — le
  // renderer sait ainsi si la protection OneDrive est seulement « pas encore
  // faite » ou carrément absente.
  return { kv, collections, secrets: { openaiKey: secretGet('openaiKey') }, oneDrive: oneDriveTarget() }
}

// ---- audio ----
function audioPut(id, bytes, mime) {
  stmts.auSet.run(String(id), String(mime || 'audio/webm'), bytes)
}
function audioGet(id) {
  const row = stmts.auGet.get(String(id))
  return row ? { mime: row.mime, data: row.data } : null
}
function audioDelete(id) {
  stmts.auDel.run(String(id))
}

// ---- backups : VACUUM INTO + rotation, recopiés hors-machine (OneDrive) ----
function oneDriveTarget() {
  const od = process.env.OneDriveConsumer || process.env.OneDrive || process.env.OneDriveCommercial
  if (!od || !fs.existsSync(od)) return null
  return path.join(od, 'Valdor', 'sauvegardes')
}

function backupNow() {
  try {
    fs.mkdirSync(backupsDir(), { recursive: true })
    const n = new Date()
    const p2 = (x) => String(x).padStart(2, '0')
    const stamp = `${n.getFullYear()}-${p2(n.getMonth() + 1)}-${p2(n.getDate())}-${p2(n.getHours())}h${p2(n.getMinutes())}`
    const target = path.join(backupsDir(), `valdor-${stamp}.db`)
    if (!fs.existsSync(target)) {
      db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
    }
    const rotate = (folder) => {
      const all = fs
        .readdirSync(folder)
        .filter((f) => f.startsWith('valdor-') && f.endsWith('.db'))
        .sort()
      for (const f of all.slice(0, Math.max(0, all.length - 14))) fs.unlinkSync(path.join(folder, f))
    }
    rotate(backupsDir())
    // Off-machine copy: a CLOSED snapshot file is safe on OneDrive (it is the
    // live WAL database that must never live there).
    const od = oneDriveTarget()
    if (od) {
      try {
        fs.mkdirSync(od, { recursive: true })
        fs.copyFileSync(target, path.join(od, path.basename(target)))
        rotate(od)
        // Rendre la copie hors-machine OBSERVABLE (Réglages) au lieu d'un échec muet.
        kvSet('oneDriveBackupAt', JSON.stringify(n.toISOString()))
        kvDel('oneDriveBackupError')
      } catch {
        // Best-effort (le snapshot LOCAL existe déjà), mais on enregistre l'échec
        // pour qu'une protection hors-machine inopérante ne reste pas invisible.
        try {
          kvSet('oneDriveBackupError', JSON.stringify(new Date().toISOString()))
        } catch {
          /* ignore */
        }
      }
    }
    kvDel('backupError')
    return target
  } catch {
    try {
      kvSet('backupError', JSON.stringify(new Date().toISOString()))
    } catch {
      /* ignore */
    }
    return null
  }
}

function maybeDailyBackup() {
  try {
    const row = stmts.kvGet.get('lastBackupAt')
    const last = row ? Date.parse(JSON.parse(row.value)) : 0
    if (Date.now() - last > 20 * 3600 * 1000) {
      if (backupNow()) kvSet('lastBackupAt', JSON.stringify(new Date().toISOString()))
    }
  } catch {
    /* ignore */
  }
}

/** Full export (audio included): clean snapshot written wherever the user chose. */
function exportTo(targetPath) {
  // Écriture ATOMIQUE : VACUUM INTO vers un temporaire puis rename. Supprimer la
  // cible AVANT le VACUUM détruisait l'export précédent de l'utilisateur si le
  // VACUUM échouait ensuite (disque plein, verrou). L'écrasement final reste
  // voulu : le dialog d'enregistrement l'a déjà confirmé.
  const target = String(targetPath)
  const tmp = `${target}.valdor-tmp`
  fs.rmSync(tmp, { force: true })
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`)
    fs.rmSync(target, { force: true })
    fs.renameSync(tmp, target)
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw e
  }
}

/**
 * Fermeture propre, appelée sur `will-quit`. Un checkpoint COMPLET du WAL
 * (TRUNCATE) replie le journal dans le fichier principal puis le vide ; close()
 * libère ensuite les verrous et retire les sidecars -wal/-shm. Sans ça, un arrêt
 * (ou une mise à jour qui relance l'app) pouvait laisser un WAL volumineux et
 * fragile — un kill brutal au mauvais moment corrompait alors la base.
 */
function shutdown() {
  try {
    db?.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    /* ignore */
  }
  try {
    embDb?.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    /* ignore */
  }
  try {
    db?.close()
  } catch {
    /* ignore */
  }
  try {
    embDb?.close()
  } catch {
    /* ignore */
  }
  db = null
  embDb = null
  stmts = null
  embStmts = null
}

module.exports = {
  init,
  boot,
  kvSet,
  kvGetRaw,
  kvDel,
  secretSet,
  secretGet,
  putEntity,
  deleteEntity,
  replaceCollection,
  searchNotes,
  audioPut,
  audioGet,
  audioDelete,
  backupNow,
  maybeDailyBackup,
  backupsDir,
  oneDriveTarget,
  exportTo,
  embPutRef,
  embDeleteRef,
  embAll,
  embGc,
  bestRestoreSnapshot,
  shutdown,
}
