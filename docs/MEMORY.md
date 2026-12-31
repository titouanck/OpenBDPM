# Mémoire partagée — OpenBDPM

> Ce fichier est la mémoire persistante du projet, partagée entre tous les agents IA.  
> **Règle** : le lire en début de session et le tenir à jour à chaque avancée notable. Ne jamais y écrire de clés secrètes.

Dernière mise à jour : **31 décembre 2026**

---

## 1. État actuel de la production

| Composant | Statut | Détails |
|---|---|---|
| **Site & API publique** | ✅ En ligne | `https://openbdpm.korch.app` (Cloudflare Worker sur zone `korch.app`, ID `212a95cf9f0ed9087e4da2ced8bb85d6`). Pages statiques + `/openapi.json` + `/v1/status` en HTTP `200`. `/v1/medicaments` renvoie `503` tant que la révision 1 n’est pas finalisée. |
| **Base Cloudflare D1** | 🔄 Remplissage initial en cours | Base `openbdpm` (`c32b226f-fea5-4241-bf4b-1be272633b18`, région `WEUR`). Migrations `0001_init.sql` et `0002_search_tokens.sql` appliquées. **15 884 / 15 884 fiches médicaments** déjà chargées ; **66 864 / 398 178** écritures initiales effectuées le 31/12/2026 (`rev = 1` en `staging`). |
| **Stockage Cloudflare R2** | ✅ Prêt | Bucket privé `openbdpm-raw` (`WEUR`), endpoint `https://cdf9db9a23b14b3dceb9142515e1d40e.r2.cloudflarestorage.com`. Contient déjà les 11 fichiers bruts BDPM (`raw/sha256/*.bin`). |
| **Protection anti-spam** | ✅ Active | Règle Cloudflare Rate Limiting gratuite sur `korch.app` (`/*`, 100 req / 10 s / IP → Block 10 s) + limiteur interne Worker (90 req/min). |
| **Robot de synchro (Scaleway)** | ✅ Actif & vérifié | **Scaleway Serverless Jobs** `openbdpm-sync` (Paris `fr-par`), image `rg.fr-par.scw.cloud/openbdpm/sync:v1` (`linux/amd64`, 65,5 Mo), `1 vCPU`, `1024 MB`, timeout `180 s`, cron **`42 * * * *` (UTC)**. Premier run manuel validé le 31/12/2026 (`paused_timeout`, 0 erreur, 66 864 lignes écrites). |
| **Ancien projet GCP** | 🛑 Abandonné | Projet `openbdpm-sync` sur GCP arrêté/abandonné suite aux erreurs Cloud Shell / Cloud Build. Peut être supprimé définitivement dans la console GCP. |

---

## 2. Identifiants non secrets utiles

- **Cloudflare Account ID** : `cdf9db9a23b14b3dceb9142515e1d40e`
- **Cloudflare D1 Database ID (`openbdpm`)** : `c32b226f-fea5-4241-bf4b-1be272633b18`
- **Cloudflare Zone ID (`korch.app`)** : `212a95cf9f0ed9087e4da2ced8bb85d6`
- **Cloudflare R2 Bucket / Endpoint** : `openbdpm-raw` / `https://cdf9db9a23b14b3dceb9142515e1d40e.r2.cloudflarestorage.com`
- **Scaleway Container Registry** : `rg.fr-par.scw.cloud/openbdpm/sync:v1` (namespace public `openbdpm`, région `fr-par`)
- **Variables d’environnement du job Scaleway** : `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_DATABASE_ID`, `CLOUDFLARE_D1_API_TOKEN`, `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (les budgets D1 `85000`/`4000000` et `MAX_RUN_DURATION_MS=150000` sont gérés par défaut dans `src/sync/cli.ts`).

---

## 3. Décisions d’architecture & pièges connus

- **API HTTP Cloudflare D1 (`/query`)** : n’accepte qu’un seul objet `{ sql, params }` par appel (pas de tableau JSON) et ~95 paramètres liés max. `src/sync/d1-client.ts` fait du batching `INSERT` multi-lignes paramétré (<= 95 params, concurrence 4, retry).
- **Mémoire du job de synchro** : `src/sync/engine.ts` et `src/sync/exports.ts` traitent les fichiers en streaming (un fichier à la fois, exports écrits dans des fichiers temporaires puis uploadés en streaming via `storage.putFile` et supprimés immédiatement) avec `NODE_OPTIONS="--max-old-space-size=256"`.
- **Quota gratuit D1 (100 000 écritures/jour)** : le chargement initial demande **398 178 écritures** (tables BDPM + `search_tokens`). Avec `D1_DAILY_WRITE_BUDGET=85000`, il se répartit automatiquement sur **~5 jours** en reprenant via `sync_state.progress_json`. Une fois `rev = 1` complet + exports générés dans R2, `active_pointer.active_rev` passe à `1` et l’API passe en HTTP `200`.
- **Particularités réelles des 11 fichiers BDPM (audit du 28/12/2026)** :
  - Encodage mixte : UTF-8 (`CIS_CIP_bdpm.txt`, `HAS_LiensPageCT_bdpm.txt`, `CIS_InfoImportantes.txt`) vs Windows-1252 (les 8 autres).
  - Prix >= 1 000 € avec séparateur de milliers virgule (`1,466,29` → `"1466.29"`).
  - `CIS_COMPO` utilise `FT` au lieu de `ST` ; `CIS_CIP_Dispo_Spec` a des doublons et des CIP vides (`portee: "cis"`) ; `CIS_InfoImportantes` a des dates `YYYY-MM-DD` et du HTML `<a>`.
  - Le serveur BDPM ne renvoie pas d’`ETag`/`Last-Modified` : détection de changement par SHA-256.
- **Environnement Mac local** : `colima` et `docker` ont été installés via Homebrew pour builder l’image `linux/amd64`. `colima` est arrêté quand il ne sert pas (`colima stop`).

---

## 4. Reste à faire / vérifications à venir

1. **Automatique (~4–5 jours)** : laisser le cron Scaleway (`42 * * * *` UTC) finir les ~331 000 écritures restantes.
2. **À J+5 (ouverture officielle)** : vérifier :
   - `https://openbdpm.korch.app/v1/status` → `etat: "ok"`, `versionActive: 1`
   - `https://openbdpm.korch.app/v1/medicaments?search=doliprane` → HTTP `200`
   - `https://openbdpm.korch.app/v1/medicaments/60234100` → HTTP `200`
   - `https://openbdpm.korch.app/v1/export?format=sqlite` → téléchargement OK
3. **Optionnel (ménage)** : supprimer le projet GCP `openbdpm-sync` dans Google Cloud Console ; optionnellement désinstaller `colima`/`docker` du Mac si plus besoin de rebuilder l’image.

---

## 5. Journal des sessions

- **28 décembre 2026** : Développement complet d’OpenBDPM V1, audit des 11 vrais fichiers BDPM, tests (`17/17` + `3/3` réels), déploiement Cloudflare (Worker + D1 + R2 + `openbdpm.korch.app` + Rate Limiting). Tentative GCP Cloud Run abandonnée après blocages Docker/IAM Cloud Shell.
- **31 décembre 2026** : Migration de la synchro vers **Scaleway Serverless Jobs** (`fr-par`, cron `42 * * * *` UTC). Image `rg.fr-par.scw.cloud/openbdpm/sync:v1` buildée et poussée. Premier run manuel réussi (`paused_timeout`, 66 864 écritures D1, 15 884/15 884 `medicament_fiches` insérées). Mise en place de la mémoire partagée agnostique IA (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursor/rules/openbdpm.mdc`, `docs/MEMORY.md`). Audit pré-attente de 4 jours : correction d’un bug de reprise en milieu de table (double décalage `alreadyStaged` + `cursor.rowOffset`), pagination par `rowid` des lectures `existingRows`, pause propre avant exports si temps restant < 50 %, et `NODE_OPTIONS="--max-old-space-size=512"`.
