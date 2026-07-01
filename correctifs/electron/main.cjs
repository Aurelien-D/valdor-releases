/* ============ VALDOR — ELECTRON MAIN PROCESS ============ */
const { app, BrowserWindow, Menu, Tray, ipcMain, session, shell, globalShortcut, nativeImage, dialog, clipboard, desktopCapturer, screen } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const crypto = require('node:crypto')
const { execFile } = require('node:child_process')
const db = require('./db.cjs')
const mcp = require('./mcp.cjs')
const mobile = require('./mobile.cjs')
const { createGoogle } = require('./google.cjs')
const { dHash64 } = require('./dhash.cjs')

// Windows toasts (reminders) need a stable AppUserModelID.
app.setAppUserModelId('fr.valdor.assistant')

// Personal single-user app: a second launch focuses the existing window
// instead of opening a second one (two windows on one SQLite DB is asking
// for trouble).
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let win = null
  let tray = null
  let quitting = false
  let dbInfo = null
  const shortcutStatus = { capture: false, dictate: false }
  /**
   * État d'auto-update OBSERVABLE : lu au mount du renderer ET poussé à chaque
   * changement. Avant, toute erreur était avalée en silence — un feed cassé
   * (release restée draft, latest.yml dépareillé, owner mal réglé, 403 anonyme)
   * laissait l'utilisateur bloqué sur une vieille version sans jamais le savoir.
   * phase : idle | disabled | checking | downloading | downloaded | not-available | error
   * reason (si disabled) : dev | portable | no-bundle | init-error
   */
  const updateInfo = { phase: 'idle', version: null, lastCheckAt: null, lastError: null, reason: null }
  let autoUpdater = null
  /** Vérification de MAJ à la demande (bouton « Rechercher une mise à jour ») — assignée par initUpdater. */
  let checkForUpdatesNow = null
  const broadcastUpdate = () => {
    try {
      win?.webContents.send('valdor:update-status', { ...updateInfo })
    } catch {
      /* fenêtre pas prête — l'état sera relu au mount via get-update-status */
    }
  }
  const setUpdate = (patch) => {
    Object.assign(updateInfo, patch)
    broadcastUpdate()
  }
  const startHidden = process.argv.includes('--hidden')

  const showWindow = () => {
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }

  // Domaines vers lesquels un lien peut s'ouvrir dans le navigateur externe.
  const OPEN_EXTERNAL_HOSTS = /(^|\.)(openai\.com|open-meteo\.com|github\.com|google\.com|googleapis\.com|googleusercontent\.com)$/i

  // Connecteur Google (Gmail + Agenda) : OAuth + proxy API, instancié après db.init().
  let google = null

  // ---- contrôle du PC (verbes OS) : l'opt-in, l'allow-list d'apps et les racines
  // de fichiers sont AUTORITAIRES ICI (jamais on ne fait confiance au renderer seul).
  // L'undo OS étant limité, chaque action est journalisée (audit append-only). ----
  const osSettings = () => {
    try {
      return JSON.parse(db.kvGetRaw('settings') ?? 'null') || {}
    } catch {
      return {}
    }
  }
  const osAllowedRoots = (s) => {
    const def = ['home', 'desktop', 'documents', 'downloads', 'music', 'videos', 'pictures'].map((k) => {
      try {
        return app.getPath(k)
      } catch {
        return null
      }
    })
    const extra = Array.isArray(s.osRoots) ? s.osRoots.filter((r) => typeof r === 'string' && r.trim()) : []
    return [...def, ...extra].filter(Boolean)
  }
  // Canonicalise en RÉSOLVANT les liens symboliques/jonctions — path.resolve ne
  // les suit pas : une jonction Documents\X → C:\ ferait passer file:read/mutate
  // hors des racines autorisées. Cible inexistante (write_file) : on canonicalise
  // l'ancêtre existant le plus profond puis on recolle le reste, pour que le test
  // de préfixe porte toujours sur un chemin réel.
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
  // Racines et cible passent par la MÊME canonicalisation (un Documents redirigé
  // vers OneDrive reste cohérent des deux côtés du test).
  const underRoot = (p, roots) => {
    let real
    try {
      real = realCanonical(p)
    } catch {
      return false
    }
    const low = real.toLowerCase()
    return roots.some((r) => {
      let rr
      try {
        rr = realCanonical(r).toLowerCase()
      } catch {
        return false
      }
      return low === rr || low.startsWith(rr.endsWith(path.sep) ? rr : rr + path.sep)
    })
  }
  const osAudit = (entry) => {
    try {
      fs.appendFileSync(path.join(app.getPath('userData'), 'os-actions.log'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
    } catch {
      /* le journal ne doit jamais bloquer ni faire échouer l'action */
    }
  }

  // ---- P4 : ARÈNE COMPUTER-USE (pilotage écran). L'ÉTAT de session est AUTORITAIRE ICI
  // (jamais le renderer seul). screen:capture refuse si non armé. cu:input N'INJECTE que si
  // la session a été armée en mode RÉEL (cu.live) ET que le SECOND opt-in
  // computerUseInjectionEnabled est ON (P4.3) — sinon il refuse (mode essai, comme P4.1). La
  // capture (desktopCapturer) ne touche jamais le disque : seul un hash est journalisé. ----
  let cu = null // { phase:'armed'|'running', goal, startedAt, actions, live } ou null
  const cuView = () => (cu ? { phase: cu.phase, goal: cu.goal, actions: cu.actions, startedAt: cu.startedAt, live: cu.live } : null)
  const cuBroadcast = () => win?.webContents.send('valdor:cu-state', cuView())
  const cuStop = (reason) => {
    if (cu) osAudit({ verb: 'cu:stop', reason, actions: cu.actions, live: cu.live })
    cu = null
    cuBroadcast()
  }
  // Plafonds NON contournables, MIROIR de COMPUTER_DEFAULTS (src/logic/computer.ts, autorité
  // côté renderer/tests). Re-appliqués ICI car le main ne fait jamais confiance au renderer.
  const CU_CAPS = { maxActions: 50, maxDurationMs: 5 * 60 * 1000, maxTypeLen: 2000, maxDragPoints: 64, maxWaitMs: 5000 }
  const CU_BUTTONS = ['left', 'right', 'middle']
  // Touches autorisées pour keypress (FIGÉES ici → le modèle ne peut pas réclamer une touche
  // arbitraire/dangereuse). Combos courants + modificateurs ; tout le reste est refusé.
  const CU_KEY_VK = {
    enter: 0x0d, return: 0x0d, tab: 0x09, escape: 0x1b, esc: 0x1b, space: 0x20, backspace: 0x08, delete: 0x2e, del: 0x2e,
    home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, up: 0x26, down: 0x28, left: 0x25, right: 0x27, insert: 0x2d,
    ctrl: 0x11, control: 0x11, alt: 0x12, shift: 0x10, win: 0x5b, meta: 0x5b, cmd: 0x5b,
    a: 0x41, c: 0x43, v: 0x56, x: 0x58, z: 0x5a, y: 0x59, s: 0x53, f: 0x46, n: 0x4e, w: 0x57, t: 0x54, l: 0x4c, r: 0x52, p: 0x50,
    f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75, f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
  }
  // Touches média via keybd_event (P/Invoke) : codes VK FIXES (jamais issus du
  // modèle), commande PowerShell figée — aucune dépendance native, aucune chaîne libre.
  const MEDIA_VK = { play: 0xb3, pause: 0xb3, next: 0xb0, prev: 0xb1, volup: 0xaf, voldown: 0xae }
  const sendMediaKey = (vk) => {
    const ps = `Add-Type -Name K -Namespace V -MemberDefinition '[DllImport("user32.dll")]public static extern void keybd_event(byte b,byte s,uint f,System.UIntPtr e);'; [V.K]::keybd_event(${vk},0,1,[System.UIntPtr]::Zero); [V.K]::keybd_event(${vk},0,3,[System.UIntPtr]::Zero)`
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true }, () => {})
  }

  // ---- P4.3 : INJECTION RÉELLE du pilotage d'écran. Gardée par le triple gate de cu:input. ----
  const cuClampInt = (v, max) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null
    const n = Math.round(v)
    return n < 0 || n >= max ? null : n
  }
  // Re-valide ET re-borne une action issue du renderer (DÉFENSE EN PROFONDEUR — le main ne fait
  // jamais confiance au renderer). Renvoie un payload NORMALISÉ (données pures prêtes pour le
  // script figé : VK résolus ici, texte/coords bornés) ou { error }. Miroir de parseComputerAction.
  const cuValidateAction = (raw, scr) => {
    if (!raw || typeof raw !== 'object') return { error: 'Action vide.' }
    const t = typeof raw.type === 'string' ? raw.type : ''
    const xy = () => {
      const x = cuClampInt(raw.x, scr.width)
      const y = cuClampInt(raw.y, scr.height)
      return x === null || y === null ? null : { x, y }
    }
    switch (t) {
      case 'click': {
        const p = xy()
        if (!p) return { error: 'Coordonnées hors écran.' }
        return { action: { type: 'click', x: p.x, y: p.y, button: CU_BUTTONS.includes(raw.button) ? raw.button : 'left' } }
      }
      case 'double_click': {
        const p = xy()
        if (!p) return { error: 'Coordonnées hors écran.' }
        return { action: { type: 'double_click', x: p.x, y: p.y, button: 'left' } }
      }
      case 'move': {
        const p = xy()
        if (!p) return { error: 'Coordonnées hors écran.' }
        return { action: { type: 'move', x: p.x, y: p.y } }
      }
      case 'scroll': {
        const p = xy()
        if (!p) return { error: 'Coordonnées hors écran.' }
        const sy = typeof raw.scrollY === 'number' && Number.isFinite(raw.scrollY) ? Math.max(-10000, Math.min(10000, Math.round(raw.scrollY))) : 0
        return { action: { type: 'scroll', x: p.x, y: p.y, scrollY: sy } }
      }
      case 'type': {
        const text = typeof raw.text === 'string' ? raw.text : ''
        if (!text) return { error: 'Texte vide.' }
        return { action: { type: 'type', text: text.slice(0, CU_CAPS.maxTypeLen) } }
      }
      case 'keypress': {
        const keys = Array.isArray(raw.keys) ? raw.keys : []
        if (!keys.length || keys.length > 8) return { error: 'Combinaison de touches invalide.' }
        const vks = []
        for (const k of keys) {
          const vk = typeof k === 'string' ? CU_KEY_VK[k.toLowerCase().trim()] : undefined
          if (vk === undefined) return { error: `Touche non autorisée : ${String(k)}.` }
          vks.push(vk)
        }
        return { action: { type: 'keypress', vks } }
      }
      case 'drag': {
        const rawPath = Array.isArray(raw.path) ? raw.path : []
        if (!rawPath.length || rawPath.length > CU_CAPS.maxDragPoints) return { error: 'Chemin de glisser invalide.' }
        const pathPts = []
        for (const pt of rawPath) {
          const x = cuClampInt(pt && pt.x, scr.width)
          const y = cuClampInt(pt && pt.y, scr.height)
          if (x === null || y === null) return { error: 'Point de glisser hors écran.' }
          pathPts.push({ x, y })
        }
        return { action: { type: 'drag', path: pathPts } }
      }
      default:
        return { error: `Action « ${t || '?'} » non injectable.` }
    }
  }
  // Script PowerShell FIGÉ : AUCUNE donnée du modèle n'est interpolée DANS le code. L'action
  // normalisée arrive en JSON base64 via une variable d'ENV → coordonnées/texte sont des
  // DONNÉES, jamais du CODE (pas d'injection PowerShell possible). P/Invoke user32 :
  // SetCursorPos + mouse_event (souris/molette), keybd_event (combos VK) et SendInput
  // KEYEVENTF_UNICODE (frappe, tout caractère quelle que soit la disposition). DPI-aware pour
  // que (x,y) tombe au bon pixel. NB : le mapping DPI et le sens de la molette sont à VÉRIFIER
  // sur la machine Windows via la croix de calibration du panneau d'essai (P4.2.0).
  const CU_INJECT_PS = `
$ErrorActionPreference='Stop'
$json=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:VALDOR_CU_ACTION_B64))
$a=$json | ConvertFrom-Json
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class VCU {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint dx,uint dy,int d,UIntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk,byte sc,uint f,UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] i, int cb);
  [StructLayout(LayoutKind.Sequential)] public struct KI { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public KI ki; }
}
"@
[VCU]::SetProcessDPIAware() | Out-Null
function Click([int]$x,[int]$y,[string]$btn,[int]$n){
  [VCU]::SetCursorPos($x,$y) | Out-Null
  $down=0x02; $up=0x04
  if($btn -eq 'right'){$down=0x08;$up=0x10}
  if($btn -eq 'middle'){$down=0x20;$up=0x40}
  for($i=0;$i -lt $n;$i++){ [VCU]::mouse_event($down,0,0,0,[UIntPtr]::Zero); [VCU]::mouse_event($up,0,0,0,[UIntPtr]::Zero) }
}
function TypeText([string]$s){
  $sz=[Runtime.InteropServices.Marshal]::SizeOf([type]([VCU+INPUT]))
  foreach($ch in $s.ToCharArray()){
    $d=New-Object VCU+INPUT; $d.type=1; $d.ki.wScan=[ushort][char]$ch; $d.ki.dwFlags=0x0004
    $u=New-Object VCU+INPUT; $u.type=1; $u.ki.wScan=[ushort][char]$ch; $u.ki.dwFlags=(0x0004 -bor 0x0002)
    [VCU]::SendInput(2,@($d,$u),$sz) | Out-Null
  }
}
switch($a.type){
  'move'         { [VCU]::SetCursorPos([int]$a.x,[int]$a.y) | Out-Null }
  'click'        { Click ([int]$a.x) ([int]$a.y) ([string]$a.button) 1 }
  'double_click' { Click ([int]$a.x) ([int]$a.y) 'left' 2 }
  'scroll'       { [VCU]::SetCursorPos([int]$a.x,[int]$a.y) | Out-Null; [VCU]::mouse_event(0x0800,0,0,([int]$a.scrollY),[UIntPtr]::Zero) }
  'keypress'     { $vks=@($a.vks); foreach($v in $vks){ [VCU]::keybd_event([byte]$v,0,1,[UIntPtr]::Zero) }; for($i=$vks.Count-1;$i -ge 0;$i--){ [VCU]::keybd_event([byte]$vks[$i],0,3,[UIntPtr]::Zero) } }
  'type'         { TypeText ([string]$a.text) }
  'drag'         { $p=@($a.path); if($p.Count -gt 0){ [VCU]::SetCursorPos([int]$p[0].x,[int]$p[0].y)|Out-Null; [VCU]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero); foreach($pt in $p){ [VCU]::SetCursorPos([int]$pt.x,[int]$pt.y)|Out-Null; Start-Sleep -Milliseconds 10 }; [VCU]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero) } }
  default        { throw 'type non supporté' }
}
Write-Output 'OK'
`.trim()
  const cuInject = (action) =>
    new Promise((resolve) => {
      let b64
      try {
        b64 = Buffer.from(JSON.stringify(action), 'utf8').toString('base64')
      } catch {
        resolve({ ok: false, error: 'Action non sérialisable.' })
        return
      }
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', CU_INJECT_PS],
        { windowsHide: true, timeout: 25000, env: { ...process.env, VALDOR_CU_ACTION_B64: b64 } },
        (err, stdout, stderr) => {
          if (err) {
            // On REMONTE la vraie cause (au lieu d'un « impossible » opaque) : délai dépassé,
            // blocage antivirus, ou exception PowerShell — pour pouvoir diagnostiquer en conditions réelles.
            const reason = err.killed
              ? 'délai dépassé (le système a mis trop de temps à répondre).'
              : (String(stderr).trim().split('\n').filter(Boolean).pop() || err.message || 'cause inconnue.')
            resolve({ ok: false, error: `Injection système impossible : ${reason.slice(0, 200)}` })
          } else if (String(stdout).includes('OK')) resolve({ ok: true })
          else resolve({ ok: false, error: 'Injection sans confirmation du système.' })
        },
      )
    })
  // Assainit un titre → nom de fichier sûr : lettres/chiffres/espace/_/- seulement
  // (accents conservés), noms réservés Windows préfixés, longueur bornée. Tue « .. »,
  // « : » (flux ADS), séparateurs de chemin — la sortie ne peut pas s'échapper du dossier.
  const sanitizeDocName = (raw) => {
    let s = String(raw == null ? '' : raw)
      .replace(/[^\p{L}\p{N} _-]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
      .trim()
    if (!s) return null
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = `_${s}`
    return s
  }

  const createWindow = () => {
    win = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 900,
      minHeight: 600,
      show: !startHidden,
      backgroundColor: '#efe4d2',
      autoHideMenuBar: true,
      title: 'Valdor Assistant',
      icon: path.join(__dirname, 'assets', 'tray.png'),
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        // SQLite now lives in the main process behind IPC — the renderer
        // runs fully sandboxed.
        sandbox: true,
        spellcheck: false,
        // The app lives in the tray: reminder timers must keep ticking
        // while the window is hidden.
        backgroundThrottling: false,
      },
    })

    // External links open in the user's browser, never inside the app shell —
    // et UNIQUEMENT vers les domaines attendus (OpenAI, Open-Meteo, GitHub).
    // Une allowlist évite qu'un lien injecté ouvre un domaine arbitraire.
    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const u = new URL(url)
        if (u.protocol === 'https:' && OPEN_EXTERNAL_HOSTS.test(u.hostname)) shell.openExternal(url)
      } catch {
        /* URL malformée — refusée */
      }
      return { action: 'deny' }
    })

    // Closing the window hides to tray; the app (and its reminders) keep
    // running. Real quit goes through the tray menu or app quit.
    win.on('close', (e) => {
      if (!quitting) {
        e.preventDefault()
        win.hide()
      }
    })

    if (process.env.VITE_DEV_SERVER_URL) {
      win.loadURL(process.env.VITE_DEV_SERVER_URL)
    } else {
      win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
    }
  }

  // Reconstruit à chaque changement d'état (une mise à jour téléchargée ajoute son entrée).
  const buildTrayMenu = () =>
    Menu.buildFromTemplate(
      [
        { label: 'Ouvrir Valdor', click: showWindow },
        {
          label: 'Capture rapide\tCtrl+Alt+V',
          click: () => {
            showWindow()
            win?.webContents.send('valdor:quick-capture')
          },
        },
        {
          label: 'Dicter une tâche\tCtrl+Alt+M',
          click: () => {
            showWindow()
            win?.webContents.send('valdor:dictate')
          },
        },
        {
          label: 'Parler à Valdor\tCtrl+Alt+J',
          click: () => {
            showWindow()
            win?.webContents.send('valdor:voice')
          },
        },
        updateInfo.phase === 'downloaded' && updateInfo.version
          ? {
              label: `Installer la mise à jour (v${updateInfo.version})`,
              click: () => autoUpdater?.quitAndInstall(),
            }
          : null,
        { type: 'separator' },
        {
          label: 'Quitter',
          click: () => {
            quitting = true
            app.quit()
          },
        },
      ].filter(Boolean),
    )

  const createTray = () => {
    const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'))
    tray = new Tray(icon)
    tray.setToolTip('Valdor Assistant')
    tray.setContextMenu(buildTrayMenu())
    tray.on('double-click', showWindow)
  }

  /**
   * Auto-update via GitHub Releases (dépôt public valdor-releases, sans token).
   * NO-OP strict tant que : app non packagée, version PORTABLE (sinon elle
   * s'auto-installerait en NSIS au quit !), owner GitHub non réglé (kv
   * 'updateOwner', via Réglages), ou bundle vendor absent. Toute erreur
   * (feed inexistant, hors-ligne) est avalée — un EventEmitter 'error' sans
   * listener TUERAIT le main process toutes les 6 h.
   */
  const initUpdater = () => {
    if (!app.isPackaged) return setUpdate({ phase: 'disabled', reason: 'dev' })
    if (process.env.PORTABLE_EXECUTABLE_FILE || process.env.PORTABLE_EXECUTABLE_DIR) return setUpdate({ phase: 'disabled', reason: 'portable' })
    // Compte par défaut : Aurelien-D. Le réglage kv 'updateOwner' peut le
    // remplacer — et on PARDONNE les formats humains (URL complète collée,
    // espaces…). Un champ vide retombe sur le défaut : il ne doit JAMAIS
    // désactiver silencieusement les mises à jour.
    const normalizeOwner = (raw) =>
      String(raw ?? '')
        .trim()
        .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
        .split(/[/?#\s]/)[0]
        .trim()
    // ALLOWLIST des comptes de mise à jour. Le kv 'updateOwner' est écritable par
    // le renderer (db:kv-set) : sans signature de code, accepter n'importe quel
    // compte GitHub au format valide permettrait à un renderer compromis de
    // détourner le feed vers un dépôt arbitraire et d'installer un binaire
    // hostile au prochain cycle de 6 h. Seuls les comptes listés ICI sont
    // suivis ; tout autre valeur retombe sur le défaut (jamais un blocage muet).
    const ALLOWED_OWNERS = ['aurelien-d']
    let owner = 'Aurelien-D'
    try {
      const v = JSON.parse(db.kvGetRaw('updateOwner') ?? 'null')
      const cand = typeof v === 'string' ? normalizeOwner(v) : ''
      if (cand && ALLOWED_OWNERS.includes(cand.toLowerCase())) owner = cand
    } catch {
      /* ignore */
    }
    try {
      autoUpdater = require('./vendor/updater.cjs').autoUpdater
    } catch {
      // bundle absent (build sans pré-étape) — pas d'updater, pas de crash
      return setUpdate({ phase: 'disabled', reason: 'no-bundle' })
    }
    try {
      autoUpdater.logger = null
      autoUpdater.autoDownload = true
      // « installe au prochain quit réel » : choix explicite, pas défaut subi
      autoUpdater.autoInstallOnAppQuit = true
      // Jamais de « mise à jour » vers une version inférieure : intention explicite,
      // pas le défaut subi d'electron-updater.
      autoUpdater.allowDowngrade = false
      // Toute erreur (feed inexistant, hors-ligne, 403 anonyme) est désormais
      // ENREGISTRÉE et exposée — un EventEmitter 'error' sans listener tuerait
      // le main toutes les 6 h, mais l'avaler en silence cachait les pannes.
      autoUpdater.on('error', (e) => setUpdate({ phase: 'error', lastError: String(e?.message ?? e ?? 'erreur inconnue').slice(0, 300) }))
      autoUpdater.on('checking-for-update', () => setUpdate({ phase: 'checking' }))
      autoUpdater.on('update-available', (info) => setUpdate({ phase: 'downloading', version: info?.version ?? null }))
      autoUpdater.on('update-not-available', () => setUpdate({ phase: 'not-available' }))
      autoUpdater.on('download-progress', () => {
        if (updateInfo.phase !== 'downloading') setUpdate({ phase: 'downloading' })
      })
      autoUpdater.on('update-downloaded', (info) => {
        setUpdate({ phase: 'downloaded', version: info?.version ?? '?' })
        tray?.setContextMenu(buildTrayMenu())
      })
      autoUpdater.setFeedURL({ provider: 'github', owner, repo: 'valdor-releases' })
      const check = () => {
        setUpdate({ phase: 'checking', lastCheckAt: new Date().toISOString(), lastError: null })
        return autoUpdater.checkForUpdates().catch(() => {})
      }
      checkForUpdatesNow = check // vérification manuelle (bouton Réglages)
      setTimeout(check, 30_000)
      setInterval(check, 6 * 3600 * 1000)
    } catch (e) {
      autoUpdater = null
      setUpdate({ phase: 'disabled', reason: 'init-error', lastError: String(e?.message ?? e ?? '').slice(0, 300) })
    }
  }

  /**
   * Serveur MCP local (opt-in, Réglages) : le protocole vit dans mcp.cjs, les
   * outils dans le renderer — chaque tools/list et tools/call lui est relayé
   * par IPC et attend sa réponse (15 s max, sinon erreur JSON-RPC propre).
   * Localhost strict ; un port pris ne plante rien : l'erreur est lisible
   * dans Réglages via getMcpStatus.
   */
  let mcpServer = null
  let mcpState = { running: false, port: 0, error: null }
  let mcpSeq = 0
  const mcpPending = new Map()
  const mcpForward = (kind, payload) =>
    new Promise((resolve, reject) => {
      if (!win || win.webContents.isDestroyed()) {
        reject(new Error("L'interface de Valdor n'est pas prête."))
        return
      }
      const id = ++mcpSeq
      const timer = setTimeout(() => {
        mcpPending.delete(id)
        reject(new Error("Valdor n'a pas répondu (15 s)."))
      }, 15_000)
      mcpPending.set(id, { resolve, reject, timer })
      win.webContents.send('valdor:mcp-request', { id, kind, payload })
    })
  const applyMcp = (enabled, port) => {
    if (mcpServer) {
      try {
        mcpServer.close()
      } catch {
        /* déjà fermé */
      }
      mcpServer = null
    }
    mcpState = { running: false, port: 0, error: null }
    if (!enabled) return
    const p = Number.isInteger(port) && port > 1023 && port < 65536 ? port : 6178
    mcpServer = mcp.createMcpServer({
      port: p,
      version: app.getVersion(),
      forward: mcpForward,
      onError: (e) => {
        mcpState = { running: false, port: p, error: e?.code === 'EADDRINUSE' ? `Le port ${p} est déjà pris — choisis-en un autre dans Réglages.` : (e?.message ?? 'Erreur du serveur MCP.') }
        mcpServer = null
      },
    })
    mcpState = { running: true, port: p, error: null }
  }

  // ---- serveur MOBILE (données du PC via Tailscale) ----
  let mobileServer = null
  let mobileBroadcast = null
  let mobileState = { running: false, url: null, error: null }
  // SYNCHRO LIVE : une écriture de données prévient les AUTRES clients. Origine 'renderer' (le bureau
  // a écrit) → on pousse aux téléphones (SSE) sans s'écho à soi-même. Origine 'mobile' (un téléphone a
  // écrit) → on pousse aux téléphones (SSE) ET au bureau (IPC), qui rechargeront depuis la source.
  const notifyDataChanged = (origin) => {
    try {
      mobileBroadcast?.()
    } catch {
      /* SSE best-effort */
    }
    if (origin === 'mobile' && win && !win.webContents.isDestroyed()) win.webContents.send('valdor:data-changed')
  }
  const applyMobile = (enabled, port) => {
    if (mobileServer) {
      try {
        mobileServer.close()
      } catch {
        /* déjà fermé */
      }
      mobileServer = null
      mobileBroadcast = null
    }
    mobileState = { running: false, url: null, error: null }
    if (!enabled) return
    const p = Number.isInteger(port) && port > 1023 && port < 65536 ? port : 6179
    const distDir = path.join(__dirname, '..', 'dist')
    const started = mobile.createMobileServer({
      port: p,
      distDir,
      db,
      onMutation: () => notifyDataChanged('mobile'),
      onError: (e) => {
        mobileState = { running: false, url: null, error: e?.code === 'EADDRINUSE' ? `Le port ${p} est déjà pris — choisis-en un autre dans Réglages.` : (e?.message ?? 'Erreur du serveur mobile.') }
        mobileServer = null
        mobileBroadcast = null
      },
    })
    if (started) {
      mobileServer = started
      mobileBroadcast = started.broadcast
      mobileState = { running: true, url: `http://${started.ip}:${p}`, error: null }
    }
  }

  app.on('second-instance', showWindow)

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null)

    // Open (and migrate / repair) the database before anything renders. A
    // hard failure must release the single-instance lock instead of leaving
    // a zombie process holding it.
    try {
      dbInfo = db.init(app.getPath('userData'))
    } catch (e) {
      dialog.showErrorBox(
        'Valdor — base de données',
        `Impossible d'ouvrir la base de données, même après tentative de restauration.\n\n${e?.message ?? e}\n\nLes sauvegardes se trouvent dans :\n${path.join(app.getPath('userData'), 'backups')}`,
      )
      app.exit(1)
      return
    }

    // Connecteur Google : prêt dès que la base (donc les secrets chiffrés) est ouverte.
    try {
      google = createGoogle({ db })
    } catch {
      google = null
    }

    // The app only ever asks for the microphone (voice memos) and
    // notifications (reminders) — grant those, deny anything else.
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(['media', 'notifications', 'audioCapture'].includes(permission))
    })

    // ---- database IPC (sync boot read, async writes) ----
    ipcMain.on('db:boot', (event) => {
      // Chemins RÉELS des dossiers de l'utilisateur (Bureau/Téléchargements…), résolus
      // ici (le renderer ne les connaît pas) : l'agent en a besoin pour appeler
      // list_dir/read_file avec le bon chemin absolu — ce sont aussi les racines autorisées.
      const userFolders = {}
      for (const k of ['home', 'desktop', 'documents', 'downloads', 'pictures']) {
        try {
          userFolders[k] = app.getPath(k)
        } catch {
          /* dossier indisponible — ignoré */
        }
      }
      event.returnValue = { ...db.boot(), dbPath: dbInfo.dbPath, restoredFrom: dbInfo.restoredFrom, userFolders }
    })
    ipcMain.handle('db:kv-set', (_e, key, value) => db.kvSet(key, value))
    ipcMain.handle('db:kv-del', (_e, key) => db.kvDel(key))
    // Les écritures de COLLECTIONS (pas les scalaires kv) notifient les téléphones (synchro live).
    ipcMain.handle('db:put', (_e, table, id, json) => { const r = db.putEntity(table, id, json); notifyDataChanged('renderer'); return r })
    ipcMain.handle('db:delete', (_e, table, id) => { const r = db.deleteEntity(table, id); notifyDataChanged('renderer'); return r })
    ipcMain.handle('db:replace', (_e, table, jsons) => { const r = db.replaceCollection(table, Array.isArray(jsons) ? jsons : []); notifyDataChanged('renderer'); return r })
    // Re-lecture complète depuis SQLite (synchro live côté bureau quand un téléphone a écrit).
    ipcMain.handle('db:reboot', () => db.boot())
    ipcMain.handle('db:search-notes', (_e, q) => db.searchNotes(q))
    ipcMain.handle('db:audio-put', (_e, id, bytes, mime) => db.audioPut(id, Buffer.from(bytes), mime))
    ipcMain.handle('db:audio-get', (_e, id) => db.audioGet(id))
    ipcMain.handle('db:audio-del', (_e, id) => db.audioDelete(id))
    // Le renderer ne peut écrire QUE ces secrets. Le jeton de rafraîchissement Google
    // (googleRefreshToken) est écrit UNIQUEMENT par google.cjs (main) — jamais via cette IPC :
    // sinon un renderer compromis pourrait l'écraser/effacer (substitution / déni de connexion).
    const SECRET_WRITABLE = new Set(['openaiKey', 'googleClientId', 'googleClientSecret'])
    ipcMain.handle('secret:set', (_e, name, value) => (SECRET_WRITABLE.has(String(name)) ? db.secretSet(String(name), value) : false))
    // ---- Google (Gmail + Agenda) : OAuth + appels API bornés. Les jetons restent dans le main. ----
    ipcMain.handle('google:connect', () => (google ? google.connect() : { ok: false, error: 'Connecteur Google indisponible.' }))
    ipcMain.handle('google:disconnect', () => (google ? google.disconnect() : { ok: true }))
    ipcMain.handle('google:status', () => (google ? google.status() : { connected: false, email: '', scopes: [], connectedAt: '' }))
    ipcMain.handle('google:api', (_e, req) => (google ? google.api(req) : { ok: false, status: 0, error: 'Connecteur Google indisponible.' }))
    ipcMain.handle('google:open-console', () => (google ? google.openConsole() : { ok: false }))
    // ---- embeddings (base sidecar, régénérable) ----
    ipcMain.handle('emb:put-ref', (_e, refId, chunks) => db.embPutRef(refId, Array.isArray(chunks) ? chunks : []))
    ipcMain.handle('emb:delete-ref', (_e, refId) => db.embDeleteRef(refId))
    ipcMain.handle('emb:all', () => db.embAll())
    ipcMain.handle('emb:gc', (_e, refIds) => db.embGc(Array.isArray(refIds) ? refIds : []))
    // Embeddings LOCAUX (opt-in) : transformers.js dans le main (jamais le renderer).
    ipcMain.handle('emb:embed', async (_e, kind, texts) => {
      try {
        const { embed } = require('./embedder.cjs')
        return await embed(app, kind === 'query' ? 'query' : 'passage', Array.isArray(texts) ? texts : [])
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e || 'Embedder local indisponible.').slice(0, 300) }
      }
    })
    ipcMain.handle('db:backup-now', () => db.backupNow())
    ipcMain.handle('db:export', async () => {
      const n = new Date()
      const stamp = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`
      const res = await dialog.showSaveDialog(win, {
        title: 'Exporter la base complète',
        defaultPath: path.join(app.getPath('documents'), `valdor-export-${stamp}.db`),
        filters: [{ name: 'Base Valdor', extensions: ['db'] }],
      })
      if (res.canceled || !res.filePath) return null
      try {
        db.exportTo(res.filePath)
        return res.filePath
      } catch {
        return null
      }
    })

    // Launch-at-startup: applied from the renderer's persisted setting.
    // On Windows the args must match those used in setLoginItemSettings,
    // otherwise openAtLogin always reads false.
    ipcMain.on('valdor:get-autostart', (event) => {
      event.returnValue = app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin
    })
    ipcMain.on('valdor:set-autostart', (_e, enabled) => {
      // Packaged only: in dev, the login item would point at electron.exe.
      if (app.isPackaged) {
        app.setLoginItemSettings({ openAtLogin: !!enabled, args: ['--hidden'] })
      }
    })

    // Which global shortcuts actually registered — a tray app must not fail
    // silently when another program already owns the combination.
    ipcMain.on('valdor:get-shortcut-status', (event) => {
      event.returnValue = shortcutStatus
    })

    // ---- serveur MCP : réponses du renderer + bascule à chaud + état pour Réglages ----
    ipcMain.on('valdor:mcp-response', (_e, msg) => {
      const p = mcpPending.get(msg?.id)
      if (!p) return
      mcpPending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg.result)
      else p.reject(new Error(typeof msg.error === 'string' && msg.error ? msg.error : "Erreur côté interface."))
    })
    ipcMain.on('valdor:mcp-apply', (_e, enabled, port) => applyMcp(!!enabled, Number(port)))
    ipcMain.on('valdor:get-mcp-status', (event) => {
      event.returnValue = { ...mcpState }
    })

    // ---- serveur mobile : bascule à chaud + état pour Réglages ----
    ipcMain.on('valdor:mobile-apply', (_e, enabled, port) => applyMobile(!!enabled, Number(port)))
    ipcMain.on('valdor:get-mobile-status', (event) => {
      event.returnValue = { ...mobileState }
    })

    // ---- auto-update : état lu au mount du renderer + installation à la demande ----
    ipcMain.on('valdor:get-update-status', (event) => {
      event.returnValue = { ...updateInfo }
    })
    ipcMain.on('valdor:install-update', () => {
      if (updateInfo.phase === 'downloaded' && autoUpdater) autoUpdater.quitAndInstall()
    })
    // Vérification de MAJ à la demande (bouton « Rechercher une mise à jour ») : rejoue
    // exactement la même vérif que les vérifs automatiques. No-op si updater inactif.
    ipcMain.on('valdor:check-update', () => {
      if (checkForUpdatesNow) checkForUpdatesNow()
    })

    ipcMain.on('valdor:open-backups', () => {
      const folder = db.backupsDir()
      fs.mkdirSync(folder, { recursive: true })
      void shell.openPath(folder)
    })

    // ---- contrôle du PC : exécution d'un verbe OS (opt-in + allow-list re-vérifiés) ----
    ipcMain.handle('os:invoke', async (_e, verb, args) => {
      const s = osSettings()
      if (s.osControlEnabled !== true) {
        osAudit({ verb, refused: 'disabled' })
        return { ok: false, error: 'Le contrôle du PC est désactivé dans les Réglages.' }
      }
      const a = args && typeof args === 'object' ? args : {}
      try {
        if (verb === 'open_url') {
          let u
          try {
            u = new URL(String(a.url ?? ''))
          } catch {
            return { ok: false, error: 'URL invalide.' }
          }
          if (u.protocol !== 'https:') return { ok: false, error: 'Seules les URL https sont autorisées.' }
          await shell.openExternal(u.href)
          osAudit({ verb, url: u.href })
          return { ok: true }
        }
        if (verb === 'open_file' || verb === 'reveal_in_explorer') {
          const p = String(a.path ?? '')
          if (!p || p.includes('..') || /^(\\\\|\/\/)/.test(p)) return { ok: false, error: 'Chemin refusé.' }
          if (!underRoot(p, osAllowedRoots(s))) return { ok: false, error: 'Chemin hors des dossiers autorisés.' }
          if (!fs.existsSync(p)) return { ok: false, error: 'Fichier ou dossier introuvable.' }
          if (verb === 'reveal_in_explorer') {
            shell.showItemInFolder(path.resolve(p))
            osAudit({ verb, path: p })
            return { ok: true }
          }
          const err = await shell.openPath(path.resolve(p))
          osAudit({ verb, path: p })
          return err ? { ok: false, error: err } : { ok: true }
        }
        if (verb === 'open_app') {
          const p = String(a.path ?? '')
          const apps = Array.isArray(s.osApps) ? s.osApps : []
          const allowed = apps.some((x) => x && typeof x.path === 'string' && path.resolve(x.path).toLowerCase() === path.resolve(p).toLowerCase())
          if (!allowed) return { ok: false, error: "Cette application n'est pas dans la liste autorisée." }
          if (!fs.existsSync(p)) return { ok: false, error: 'Application introuvable.' }
          const err = await shell.openPath(path.resolve(p))
          osAudit({ verb, path: p })
          return err ? { ok: false, error: err } : { ok: true }
        }
        if (verb === 'set_clipboard') {
          const text = String(a.text ?? '')
          const prev = clipboard.readText()
          clipboard.writeText(text)
          osAudit({ verb, len: text.length })
          return { ok: true, prev }
        }
        if (verb === 'media_control') {
          const vk = MEDIA_VK[String(a.action ?? '')]
          if (vk === undefined) return { ok: false, error: 'Commande média inconnue.' }
          sendMediaKey(vk)
          osAudit({ verb, action: a.action })
          return { ok: true }
        }
        return { ok: false, error: `Verbe OS inconnu : ${verb}.` }
      } catch (e) {
        osAudit({ verb, error: e?.message })
        return { ok: false, error: e?.message ?? 'Action impossible.' }
      }
    })

    // ---- génération de documents : écriture confinée (opt-in re-vérifié, nom assaini, non-destructif) ----
    ipcMain.handle('doc:write', async (_e, title, bytes, ext) => {
      const s = osSettings()
      if (s.docGenEnabled !== true) {
        osAudit({ verb: 'doc:write', refused: 'disabled' })
        return { ok: false, error: 'La génération de documents est désactivée dans les Réglages.' }
      }
      try {
        const safe = sanitizeDocName(title)
        if (!safe) return { ok: false, error: 'Titre de document invalide.' }
        const e = String(ext).replace(/[^a-z0-9]/gi, '').toLowerCase()
        if (!['docx', 'pdf'].includes(e)) return { ok: false, error: 'Format de document non autorisé.' }
        const dir = path.join(app.getPath('documents'), 'Valdor')
        fs.mkdirSync(dir, { recursive: true })
        let file = path.join(dir, `${safe}.${e}`)
        let n = 2
        while (fs.existsSync(file)) {
          file = path.join(dir, `${safe}-${n}.${e}`)
          n++
        }
        fs.writeFileSync(file, Buffer.from(bytes), { flag: 'wx' })
        osAudit({ verb: 'doc:write', path: file })
        return { ok: true, path: file }
      } catch (e) {
        osAudit({ verb: 'doc:write', error: e?.message })
        return { ok: false, error: e?.message ?? 'Écriture impossible.' }
      }
    })

    // ---- accès fichiers : lecture/listing + mutations, BORNÉS aux dossiers autorisés
    // (opt-in re-vérifié). Suppression = CORBEILLE (récupérable), jamais unlink. ----
    const FILE_READ_MAX = 100000
    ipcMain.handle('file:read', async (_e, op, p) => {
      const s = osSettings()
      if (s.fileAccessEnabled !== true) return { ok: false, error: "L'accès aux fichiers est désactivé dans les Réglages." }
      const file = String(p ?? '')
      if (!file || file.includes('..') || /^(\\\\|\/\/)/.test(file)) return { ok: false, error: 'Chemin refusé.' }
      if (!underRoot(file, osAllowedRoots(s))) return { ok: false, error: 'Chemin hors des dossiers autorisés.' }
      try {
        const abs = path.resolve(file)
        if (op === 'list') {
          const all = fs.readdirSync(abs, { withFileTypes: true })
          const entries = all.slice(0, 500).map((d) => `${d.isDirectory() ? '[dossier] ' : ''}${d.name}`)
          osAudit({ verb: 'file:list', path: abs, n: entries.length, total: all.length })
          // Troncature EXPLICITE (comme file:read) : l'agent doit savoir que la
          // liste est incomplète au lieu de conclure qu'un fichier n'existe pas.
          const text = entries.length ? entries.join('\n') : '(dossier vide)'
          return { ok: true, text: all.length > 500 ? `${text}\n[… liste tronquée : ${all.length - 500} entrées non affichées]` : text }
        }
        const stat = fs.statSync(abs)
        if (stat.size > 2_000_000) return { ok: false, error: 'Fichier trop volumineux à lire.' }
        const raw = fs.readFileSync(abs, 'utf8')
        osAudit({ verb: 'file:read', path: abs, bytes: stat.size })
        return { ok: true, text: raw.length > FILE_READ_MAX ? raw.slice(0, FILE_READ_MAX) + '\n[… fichier tronqué]' : raw }
      } catch (e) {
        osAudit({ verb: 'file:read', path: file, error: e?.message })
        return { ok: false, error: e?.code === 'ENOENT' ? 'Fichier ou dossier introuvable.' : e?.message ?? 'Lecture impossible.' }
      }
    })
    ipcMain.handle('file:mutate', async (_e, verb, args) => {
      const s = osSettings()
      if (s.fileAccessEnabled !== true) return { ok: false, error: "L'accès aux fichiers est désactivé dans les Réglages." }
      const a = args && typeof args === 'object' ? args : {}
      const roots = osAllowedRoots(s)
      const okPath = (x) => x && !String(x).includes('..') && !/^(\\\\|\/\/)/.test(String(x)) && underRoot(String(x), roots)
      try {
        if (verb === 'write_file') {
          const file = String(a.path ?? '')
          if (!okPath(file)) return { ok: false, error: 'Chemin hors des dossiers autorisés.' }
          const abs = path.resolve(file)
          const tmp = `${abs}.valdor-tmp`
          fs.mkdirSync(path.dirname(abs), { recursive: true })
          fs.writeFileSync(tmp, String(a.content ?? ''), 'utf8')
          fs.renameSync(tmp, abs) // écriture atomique (autorise l'écrasement explicite)
          osAudit({ verb: 'file:write', path: abs })
          return { ok: true, path: abs }
        }
        if (verb === 'move_file') {
          const from = String(a.from ?? '')
          const to = String(a.to ?? '')
          if (!okPath(from) || !okPath(to)) return { ok: false, error: 'Chemin hors des dossiers autorisés.' }
          const absTo = path.resolve(to)
          if (fs.existsSync(absTo)) return { ok: false, error: 'La destination existe déjà.' }
          fs.mkdirSync(path.dirname(absTo), { recursive: true })
          fs.renameSync(path.resolve(from), absTo)
          osAudit({ verb: 'file:move', to: absTo })
          return { ok: true, path: absTo }
        }
        if (verb === 'delete_file') {
          const file = String(a.path ?? '')
          if (!okPath(file)) return { ok: false, error: 'Chemin hors des dossiers autorisés.' }
          const abs = path.resolve(file)
          await shell.trashItem(abs) // CORBEILLE — récupérable, jamais unlink
          osAudit({ verb: 'file:delete', path: abs })
          return { ok: true, path: abs }
        }
        return { ok: false, error: `Verbe fichier inconnu : ${verb}.` }
      } catch (e) {
        osAudit({ verb: `file:${verb}`, error: e?.message })
        return { ok: false, error: e?.code === 'ENOENT' ? 'Fichier introuvable.' : e?.code === 'EXDEV' ? 'Déplacement entre disques non supporté.' : e?.message ?? 'Action impossible.' }
      }
    })

    // ---- P4 : pilotage écran (computer-use). Armement/état AUTORITAIRES ici. ----
    ipcMain.handle('cu:arm', (_e, goal, tainted, live) => {
      const s = osSettings()
      if (s.computerUseEnabled !== true) { osAudit({ verb: 'cu:arm', refused: 'disabled' }); return { ok: false, error: "Le pilotage d'écran est désactivé dans les Réglages." } }
      if (tainted === true) { osAudit({ verb: 'cu:arm', refused: 'tainted' }); return { ok: false, error: "Conversation contaminée (un contenu externe a été lu) — démarre une nouvelle conversation avant d'armer le pilotage." } }
      // GO RÉEL (P4.3) : une session en mode injection exige le SECOND opt-in. Sans lui, on
      // refuse d'armer en réel (le renderer retombera sur un essai). Le défaut reste l'essai.
      const wantLive = live === true
      if (wantLive && s.computerUseInjectionEnabled !== true) { osAudit({ verb: 'cu:arm', refused: 'injection-disabled' }); return { ok: false, error: "L'injection réelle est désactivée dans les Réglages (mode essai seulement)." } }
      cu = { phase: 'armed', goal: String(goal ?? '').slice(0, 300), startedAt: null, actions: 0, live: wantLive }
      osAudit({ verb: 'cu:arm', goal: cu.goal, live: cu.live })
      cuBroadcast()
      return { ok: true }
    })
    ipcMain.handle('cu:start', () => {
      const s = osSettings()
      if (s.computerUseEnabled !== true || !cu || cu.phase !== 'armed') return { ok: false, error: 'Session non armée.' }
      cu.phase = 'running'
      cu.startedAt = Date.now()
      osAudit({ verb: 'cu:start', goal: cu.goal })
      cuBroadcast()
      return { ok: true }
    })
    ipcMain.handle('cu:stop', () => { cuStop('user'); return { ok: true } })
    ipcMain.on('cu:get-state', (event) => { event.returnValue = cuView() })

    // Capture plein écran (écran principal) en mémoire — JAMAIS sur disque ; seul un hash
    // est journalisé. Refuse si l'opt-in est OFF ou si la session n'est pas armée.
    ipcMain.handle('cu:capture', async () => {
      const s = osSettings()
      if (s.computerUseEnabled !== true) return { ok: false, error: 'Pilotage désactivé.' }
      if (!cu) return { ok: false, error: 'Session non armée.' }
      try {
        const display = screen.getPrimaryDisplay()
        const { width, height } = display.size
        const scale = display.scaleFactor || 1
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) } })
        const src = sources[0]
        if (!src) return { ok: false, error: 'Capture indisponible.' }
        const png = src.thumbnail.toPNG()
        const hash = crypto.createHash('sha256').update(png).digest('hex').slice(0, 16)
        // dHash perceptuel (9x8 → 64 bits) pour le VERIFIER action→effet (P4.2) : built-in
        // nativeImage, ZÉRO dépendance. Sert à mesurer si l'écran a CHANGÉ entre deux captures
        // (distance de Hamming, calculée côté renderer). Le renderer ne reçoit qu'un hash opaque.
        let dhash = ''
        let sz = null
        try {
          const small = src.thumbnail.resize({ width: 9, height: 8, quality: 'good' })
          sz = small.getSize()
          dhash = dHash64(small.toBitmap(), sz.width, sz.height, 4)
        } catch {
          /* dHash indisponible → '' (le verifier le traite comme hash absent → fail-closed) */
        }
        // dw/dh = géométrie réelle du downscale (diagnostic : trace une dérive de resize().)
        osAudit({ verb: 'cu:capture', w: width, h: height, hash, dhash, dw: sz ? sz.width : 0, dh: sz ? sz.height : 0 })
        return { ok: true, dataUrl: `data:image/png;base64,${png.toString('base64')}`, width, height, dhash }
      } catch (e) {
        return { ok: false, error: e?.message ?? 'Capture impossible.' }
      }
    })

    // INJECTION RÉELLE (P4.3) — gardée par un TRIPLE gate AUTORITAIRE (miroir de canInject),
    // les plafonds (INV-6) et un re-bornage de l'action. Si l'un manque (cas par DÉFAUT : opt-in
    // d'injection OFF ou session armée en essai), RIEN n'est injecté — exactement comme P4.1.
    ipcMain.handle('cu:input', async (_e, action) => {
      const s = osSettings()
      if (s.computerUseEnabled !== true) { osAudit({ verb: 'cu:input', refused: 'disabled' }); return { ok: false, error: 'Pilotage désactivé.' } }
      if (!cu || cu.phase !== 'running') { osAudit({ verb: 'cu:input', refused: 'not-running' }); return { ok: false, error: "La session de pilotage n'est pas active." } }
      // Gate d'injection : session armée en RÉEL (cu.live) ET second opt-in ON. Sinon → essai.
      if (cu.live !== true || s.computerUseInjectionEnabled !== true) {
        osAudit({ verb: 'cu:input', refused: 'dry-run', action: action?.type })
        return { ok: false, error: "Injection désactivée (mode essai) : aucune action n'est exécutée sur l'écran." }
      }
      // Plafonds NON contournables (re-vérifiés ici, jamais confiés au renderer).
      if (cu.actions >= CU_CAPS.maxActions) { osAudit({ verb: 'cu:input', refused: 'max-actions', actions: cu.actions }); cuStop('max-actions'); return { ok: false, error: `Nombre d'actions maximal atteint (${CU_CAPS.maxActions}).` } }
      if (cu.startedAt && Date.now() - cu.startedAt > CU_CAPS.maxDurationMs) { osAudit({ verb: 'cu:input', refused: 'max-duration' }); cuStop('max-duration'); return { ok: false, error: 'Durée maximale de session atteinte.' } }
      // Re-bornage de l'action contre l'écran principal RÉEL (le renderer a pu mentir/dériver).
      let dim
      try {
        dim = screen.getPrimaryDisplay().size
      } catch {
        return { ok: false, error: 'Écran principal indisponible.' }
      }
      const v = cuValidateAction(action, { width: dim.width, height: dim.height })
      if ('error' in v) { osAudit({ verb: 'cu:input', refused: 'invalid', reason: v.error, action: action?.type }); return { ok: false, error: v.error } }
      const r = await cuInject(v.action)
      osAudit({ verb: 'cu:input', injected: r.ok, action: v.action.type, x: v.action.x, y: v.action.y, error: r.ok ? undefined : r.error })
      if (r.ok && cu) {
        cu.actions += 1
        cuBroadcast()
      }
      return r
    })

    // Daily backups run in the main process — they tick even with the
    // window hidden in the tray.
    setTimeout(() => db.maybeDailyBackup(), 15_000)
    setInterval(() => db.maybeDailyBackup(), 3600 * 1000)

    createWindow()
    createTray()
    initUpdater()

    // Serveur MCP : démarré au boot si le réglage persistant le demande
    // (le kv 'settings' du renderer porte mcpEnabled/mcpPort).
    try {
      const s = JSON.parse(db.kvGetRaw('settings') ?? 'null')
      if (s && s.mcpEnabled === true) applyMcp(true, Number(s.mcpPort))
      if (s && s.mobileAccessEnabled === true) applyMobile(true, Number(s.mobilePort))
    } catch {
      /* réglage illisible → serveur off, jamais un crash */
    }

    // System-wide quick capture — works from any app.
    shortcutStatus.capture = globalShortcut.register('Control+Alt+V', () => {
      showWindow()
      win?.webContents.send('valdor:quick-capture')
    })
    if (!shortcutStatus.capture) console.warn('Raccourci global Ctrl+Alt+V indisponible (déjà pris ?)')
    // System-wide dictation toggle. NB: Windows treats AltGr as Ctrl+Alt, and
    // the Magnifier owns Ctrl+Alt+D — hence M (« micro »), and the registration
    // result is surfaced in the UI instead of a console nobody reads.
    shortcutStatus.dictate = globalShortcut.register('Control+Alt+M', () => {
      showWindow()
      win?.webContents.send('valdor:dictate')
    })
    if (!shortcutStatus.dictate) console.warn('Raccourci global Ctrl+Alt+M indisponible (déjà pris ?)')
    // Parler à Valdor (échange vocal). Bonus : un échec d'enregistrement n'est
    // pas surfacé — le bouton micro de « Demande à Valdor » reste le chemin sûr.
    if (!globalShortcut.register('Control+Alt+J', () => {
      showWindow()
      win?.webContents.send('valdor:voice')
    })) console.warn('Raccourci global Ctrl+Alt+J indisponible (déjà pris ?)')
    // Phase 1 — voix TEMPS RÉEL (full-duplex Realtime) : Ctrl+Alt+K ouvre/coupe la conversation
    // (le renderer toggle via VoiceBar ; sans effet si l'opt-in voix est OFF).
    if (!globalShortcut.register('Control+Alt+K', () => {
      showWindow()
      win?.webContents.send('valdor:realtime')
    })) console.warn('Raccourci global Ctrl+Alt+K indisponible (déjà pris ?)')
    // P4 — ARRÊT D'URGENCE GLOBAL du pilotage d'écran (Ctrl+Alt+Espace) : coupe la session
    // côté MAIN (autorité) ET prévient le renderer pour stopper la boucle immédiatement.
    if (!globalShortcut.register('Control+Alt+Space', () => {
      cuStop('hotkey')
      win?.webContents.send('valdor:cu-stop')
    })) console.warn('Raccourci global Ctrl+Alt+Espace (STOP pilotage) indisponible (déjà pris ?)')

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else showWindow()
    })
  })

  app.on('before-quit', () => {
    quitting = true
  })
  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    // Replie + vide le WAL et ferme proprement la base : aucune mise à jour ni
    // arrêt ne doit laisser un journal fragile derrière lui (cause de corruption).
    db.shutdown()
  })
  // Window "closes" hide to tray instead — only explicit quit ends the app.
  app.on('window-all-closed', () => {
    if (quitting) app.quit()
  })
}
