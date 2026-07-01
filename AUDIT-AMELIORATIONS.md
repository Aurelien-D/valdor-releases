# Valdor Assistant — Audit d'amélioration et d'optimisation

**Version analysée : 1.58.0** (extraite de `Valdor-Assistant-Portable-1.58.0.exe`, ce dépôt ne contenant pas le code source).
Périmètre : processus principal Electron (`electron/*.cjs`, lisible dans l'asar), scripts de build/publication, bundle renderer (`dist/`, minifié — analysé superficiellement), flux de mise à jour (releases GitHub + `latest.yml`).

**Bilan global : le socle est très solide.** Sandbox + `contextIsolation` + `nodeIntegration:false`, secrets chiffrés DPAPI, SQLite en WAL avec checkpoint à l'arrêt, sauvegardes quotidiennes tournantes + copie OneDrive, restauration automatique sur corruption, OAuth PKCE avec jetons confinés au main, pilotage d'écran à triple verrou avec journal d'audit — c'est au-dessus du standard des apps Electron. Les points ci-dessous sont classés par impact.

---

## 1. Optimisations — poids et mises à jour

### 1.1 ⭐ Publier les `.blockmap` → mises à jour différentielles (impact majeur)

La release v1.58.0 ne contient que 3 assets : `latest.yml` + les deux `.exe`. **Sans `.blockmap`, electron-updater retélécharge l'installeur complet (154 Mo) à chaque mise à jour.** Or il y a eu 7 releases entre le 24 et le 26 juin : chaque poste a retéléchargé ~1 Go pour quelques Ko de code modifié (l'essentiel des 154 Mo — modèles Vosk/ONNX, wasm, polices — ne change jamais).

`copy-artifacts.cjs` copie déjà les `.blockmap` dans `release/`, mais ils n'arrivent pas dans la release publiée. À corriger dans la chaîne `app:publish` :
- vérifier que le publisher electron-builder uploade bien `*.exe.blockmap` (il le fait par défaut pour NSIS — la course entre publishers que gère `finalize-release.cjs` supprime peut-être la release qui les portait) ;
- ajouter dans `finalize-release.cjs` un **contrôle de complétude** : refuser de publier si `latest.yml` est présent mais pas `Valdor-Assistant-Installation-<version>.exe.blockmap` — symétrique du contrôle existant sur `latest.yml` ;
- au besoin, uploader les blockmaps manquants depuis `release/` via `gh release upload`.

Gain attendu : mise à jour de **154 Mo → quelques Mo** (seuls les blocs modifiés sont téléchargés).

### 1.2 Alléger l'installeur (154 Mo)

Répartition mesurée de `app.asar` (82 Mo, compressé en 7z dans l'installeur) :

| Poste | Taille | Commentaire |
|---|---|---|
| `dist/vosk/vosk-model-small-fr.tar.gz` | 41 Mo | STT hors-ligne — justifié si l'offline est un principe |
| `dist/assets/ort-wasm-simd-threaded.jsep-*.wasm` | 26 Mo | onnxruntime-web, variante **jsep** (WebGPU) |
| `dist/openwakeword/models/*.onnx` | 7,5 Mo | 9 modèles embarqués |
| `dist/assets/vosk-*.js` | 5,8 Mo | runtime vosk-browser |
| Polices (94 fichiers woff/woff2) | 1,4 Mo | 3 familles × graisses × latin/latin-ext × 2 formats |

Pistes, par ratio gain/effort :
- **ort-wasm `jsep` (26 Mo)** : si openwakeword tourne uniquement sur le backend wasm (pas WebGPU), forcer la variante `ort-wasm-simd-threaded.wasm` non-jsep (~10-12 Mo). À vérifier : `env.backends.onnx.wasm` côté openwakeword-wasm-browser. Gain potentiel ~14 Mo.
- **Modèles wake-word inutilisés** : le bundle référence `hey_jarvis`, `hey_mycroft`, `hey_rhasspy`, `valdor_v0` — mais `alexa_v0.1.onnx` (854 Ko) et `valdor1_v0.1.onnx` (206 Ko) ne semblent référencés nulle part. ~1 Mo récupérable ; et si seuls « valdor » + un alias servent vraiment, retirer jarvis/mycroft/rhasspy récupère 2,3 Mo de plus.
- **Polices** : les `.woff` sont du poids mort (Chromium lit toujours les `.woff2` ; les deux formats sont bundlés par @fontsource). Importer les fichiers `woff2` ciblés ou exclure `*.woff` du build : ~0,6 Mo. Retirer aussi les graisses/italiques non utilisées.
- **Vosk à la demande (choix de produit)** : télécharger le modèle (41 Mo) au premier usage de la dictée plutôt que l'embarquer ferait passer l'installeur à ~110 Mo, au prix du « tout fonctionne hors-ligne dès l'installation ». À ne faire que si ce principe n'est pas sacré. Avec 1.1 en place, ce point devient beaucoup moins important.

### 1.3 Démarrage : lecture boot synchrone

`db:boot` est un `sendSync` qui sérialise **toutes** les collections (JSON par entité) avant le premier rendu. Parfait à l'échelle actuelle ; à surveiller au-delà de quelques milliers de notes (bloque le renderer au boot). Piste future si besoin : boot en deux temps (kv + ids d'abord, corps en asynchrone). Idem pour `emb:all` qui rapatrie tous les vecteurs d'un coup au boot.

---

## 2. Sécurité — écarts entre l'intention et le code

### 2.1 ⭐ `updateOwner` : la garde ne fait pas ce que son commentaire promet

`main.cjs` (initUpdater) : le commentaire dit qu'un kv `updateOwner` « injecté ne doit pas pouvoir détourner le feed vers un dépôt arbitraire — surtout sans signature de code ». Mais la regex `GH_OWNER` ne valide que le **format** d'un nom de compte GitHub — **n'importe quel compte valide passe**. Et ce kv est écritable par le renderer via `db:kv-set` (aucune allowlist de clés). Chaîne d'attaque : compromission du renderer (le maillon le plus exposé : il parle à OpenAI, lit des mails Gmail, du contenu web) → `kvSet('updateOwner', 'attaquant')` → au prochain cycle de 6 h, l'app télécharge et installera un binaire non signé depuis le dépôt de l'attaquant.

Corrections possibles, par ordre de simplicité :
1. **Allowlist réelle** : `const ALLOWED_OWNERS = ['Aurelien-D']` — si le réglage doit rester, le limiter à des valeurs connues ;
2. ou déplacer ce réglage hors de portée du renderer (fichier à côté de l'exe, variable d'env, dialog de confirmation côté main lors du changement) ;
3. plus généralement, ajouter une **allowlist de clés kv sensibles** dans `db:kv-set` (comme il en existe déjà une pour `secret:set` — le motif est déjà dans le code).

### 2.2 ⭐ Serveur mobile : écriture de secrets non bornée + clé OpenAI dans `/api/boot`

Deux incohérences avec les protections du bureau, dans `mobile.cjs` :
- `PUT /api/secret/<name>` accepte **n'importe quel nom** — alors que l'IPC bureau borne à `SECRET_WRITABLE = {openaiKey, googleClientId, googleClientSecret}` précisément pour que `googleRefreshToken` ne soit écrit que par `google.cjs`. Le commentaire de main.cjs (« sinon un renderer compromis pourrait l'écraser ») vaut aussi pour un client mobile. → appliquer la même allowlist.
- `GET /api/boot` renvoie `db.boot()` **avec `secrets.openaiKey`**, sans authentification. Le serveur écoute sur l'IP Tailscale **et sur 127.0.0.1** : tout appareil du tailnet *et tout processus local* peut lire la clé (et toutes les données) quand l'accès mobile est activé.

Piste proportionnée au projet : un **jeton d'appairage** simple (généré côté bureau, affiché en QR/URL une fois, exigé en `Authorization: Bearer` sur `/api/*`). Ça ferme les deux trous d'un coup sans complexifier l'usage (le téléphone le mémorise). A minima : allowlist sur `/api/secret`, et ne pas inclure les secrets dans le boot mobile.

### 2.3 Durcissements secondaires

- **`underRoot` ne résout pas les liens symboliques/jonctions** (`path.resolve` ne suit pas les liens) : une jonction créée dans Documents vers `C:\` ferait passer `file:read`/`file:mutate` hors des racines autorisées. Utiliser `fs.realpathSync` avant le test de préfixe (en tolérant l'inexistant pour `write_file`).
- **`hostAllowed` accepte un Host vide** (`!host ||`) : un client HTTP/1.0 sans en-tête Host contourne la garde anti-rebinding. Refuser l'absence de Host coûte une ligne.
- **MCP sans jeton** : tout processus local peut appeler les outils (lecture/écriture des données). C'est un opt-in assumé, mais un jeton optionnel affiché dans Réglages (à coller dans la config du client MCP) fermerait la surface locale.
- **Validation de l'expéditeur IPC** : les handlers ne vérifient pas `event.senderFrame`. Avec une seule fenêtre sandboxée chargée en `file://`, le risque est faible — mais c'est la recommandation Electron officielle et ça coûte un helper de 5 lignes.
- **Signature de code** (déjà identifiée dans les commentaires du code) : sans elle, SmartScreen effraie à chaque install et les mises à jour reposent uniquement sur le sha512 du feed. Un certificat OV (~200-400 €/an) ou Azure Trusted Signing (~10 $/mois) réglerait aussi le verrou `script-src` de la CSP noté dans `index.html`.

---

## 3. Robustesse — petits correctifs

- **`db.exportTo`** : `rmSync(target)` puis `VACUUM INTO` — si le VACUUM échoue (disque plein, verrou), l'ancien export de l'utilisateur est déjà détruit. Écrire vers `target + '.tmp'` puis `renameSync` (le motif atomique existe déjà dans `file:mutate`/`write_file`).
- **`searchNotes`** : les jetons FTS sont nettoyés de `"` et `*` mais pas des autres opérateurs de syntaxe FTS5 — inoffensif ici car chaque jeton est requoté, OK. Rien à faire, noté pour mémoire.
- **`file:read` liste tronquée à 500 entrées silencieusement** : ajouter `[… tronqué]` comme pour la lecture de fichier, pour que l'agent sache que la liste est incomplète.
- **SSE mobile** : borner le nombre de clients (`sseClients.size > 16 → 503`) pour éviter une accumulation de sockets zombies.

---

## 4. Ce dépôt (valdor-releases)

- **Notes de version** : les releases sont publiées sans corps. Un changelog même minimal (3 lignes générées au moment du `app:publish`, ex. depuis un `CHANGELOG.md` du dépôt source) aiderait à savoir quoi tester après une mise à jour — d'autant que le rythme est soutenu.
- **Ménage des vieilles releases** : chaque release pèse ~310 Mo (2 exes). GitHub ne facture pas ce stockage, mais garder ~5 versions de recul suffit pour les rollbacks et allège la page. Attention à **ne jamais supprimer la release pointée par `latest.yml`**.

---

## Ordre d'attaque recommandé

| # | Action | Effort | Gain |
|---|---|---|---|
| 1 | Publier les `.blockmap` + contrôle de complétude dans `finalize-release.cjs` | Faible | Mises à jour 154 Mo → quelques Mo |
| 2 | Allowlist `updateOwner` (+ allowlist des clés kv sensibles) | Faible | Ferme le détournement du feed |
| 3 | Allowlist `/api/secret` + retirer `openaiKey` du boot mobile (ou jeton d'appairage) | Faible/Moyen | Ferme la fuite de clé locale/tailnet |
| 4 | `realpathSync` dans `underRoot`, Host vide refusé, export atomique | Faible | Durcissement |
| 5 | Variante ort-wasm non-jsep + purge modèles/polices inutilisés | Moyen | ~15-16 Mo d'installeur |
| 6 | Signature de code | Moyen (coût récurrent) | SmartScreen + intégrité des MAJ + CSP script-src |
