# Correctifs Valdor v1.58.0 — application de l'audit

Correctifs issus de [`AUDIT-AMELIORATIONS.md`](../AUDIT-AMELIORATIONS.md), écrits contre les
sources du processus principal telles que livrées dans l'asar de la v1.58.0 (les `.cjs`
d'`electron/` sont empaquetés tels quels — le patch s'applique donc au dépôt source).

## Contenu

- **`valdor-v1.58.0-correctifs.patch`** — diff unifié à appliquer à la racine du dépôt source :
  ```
  git apply correctifs/valdor-v1.58.0-correctifs.patch   # ou : git apply --3way
  ```
  (vérifié avec `git apply --check` contre les sources 1.58.0 vierges)
- **`electron/`** — les 4 fichiers corrigés complets (`main.cjs`, `db.cjs`, `mobile.cjs`,
  `finalize-release.cjs`), si tu préfères comparer/copier plutôt que patcher.
- **`test-correctifs.mjs`** — 16 tests sans Electron (`node correctifs/test-correctifs.mjs`
  depuis la racine du dépôt source, patch appliqué). Tous passent.

## Ce que le patch corrige

| Fichier | Correctif | Référence audit |
|---|---|---|
| `finalize-release.cjs` | La publication **refuse** une release sans `.blockmap` et **repêche** ceux de `release/` (`gh release upload`, fonctionne sur un draft). Rétablit les **mises à jour différentielles** : ~154 Mo → quelques Mo par mise à jour. | §1.1 ⭐ |
| `main.cjs` | `updateOwner` : la regex de format est remplacée par une **vraie allowlist** (`ALLOWED_OWNERS`) — un renderer compromis ne peut plus détourner le feed de mise à jour vers un compte GitHub arbitraire. | §2.1 ⭐ |
| `mobile.cjs` | `PUT /api/secret/<name>` borné à la **même allowlist que l'IPC bureau** (`openaiKey`, `googleClientId`, `googleClientSecret`) → `googleRefreshToken` n'est plus écrasable depuis le tailnet/loopback (403 + aucun write). | §2.2 ⭐ (1er point) |
| `main.cjs` | `underRoot` **résout les liens symboliques/jonctions** (`realpathSync`, ancêtre existant le plus profond pour les cibles à créer) — une jonction `Documents\X → C:\` ne fait plus sortir `file:read`/`file:mutate` des racines autorisées. Racines et cible passent par la même canonicalisation. | §2.3 |
| `mobile.cjs` | `hostAllowed` **refuse un Host absent** (la garde anti-DNS-rebinding repose sur cet en-tête). | §2.3 |
| `db.cjs` | `exportTo` **atomique** : `VACUUM INTO` vers un temporaire puis `rename` — un échec (disque plein, verrou) ne détruit plus l'export précédent. | §3 |
| `main.cjs` | `file:read` op `list` : troncature à 500 entrées **annoncée** (`[… liste tronquée : N entrées non affichées]`) au lieu de silencieuse. | §3 |
| `mobile.cjs` | Plafond de 16 clients SSE simultanés (503 au-delà) — plus d'accumulation de sockets zombies. | §3 |

## Points de vigilance après application

- **`finalize-release.cjs`** suppose que `copy-artifacts.cjs` a copié les `.blockmap` dans
  `release/` (c'est déjà le cas) et que `gh` ≥ 2.x est utilisé (résolution d'une release draft
  par tag). Au premier `app:publish`, vérifier que la release porte bien
  `Valdor-Assistant-Installation-<v>.exe.blockmap` ; la mise à jour **suivante** sera la
  première différentielle.
- **`ALLOWED_OWNERS`** (main.cjs) : si un jour le feed doit changer de compte, ajouter le
  nouveau compte à cette liste **dans le code** — c'est le but du verrou.
- **`underRoot`** : si l'utilisateur utilise des jonctions volontaires (ex. Documents redirigé
  OneDrive), le comportement reste correct car racines et cibles sont canonicalisées de la
  même façon — mais un lien *sortant* des racines sera désormais refusé (c'est le but).

## Non couvert par le patch (nécessite le dépôt source / des décisions)

- **`openaiKey` dans `GET /api/boot` du serveur mobile** : la PWA du téléphone a
  vraisemblablement besoin de la clé pour ses fonctions IA — la retirer casserait le mobile.
  La vraie solution est un **jeton d'appairage** (Bearer sur `/api/*`) avec un petit bout d'UI
  dans Réglages : à faire dans le dépôt source (audit §2.2, 2e point).
- Optimisations du **bundle renderer** (variante ort-wasm non-jsep ~−14 Mo, purge des modèles
  wake-word non référencés `alexa`/`valdor1` ~−1 Mo, polices woff/graisses inutiles ~−0,6 Mo) :
  config Vite/electron-builder du dépôt source (audit §1.2).
- **Signature de code**, jeton MCP optionnel, validation `senderFrame` IPC (audit §2.3).
