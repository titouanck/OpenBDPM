# État d’avancement et reste à faire — OpenBDPM

Dernière mise à jour : **28 décembre 2026**

---

## ✅ Déjà fait

- **Code & GitHub** : dépôt `titouanck/OpenBDM` (`main`, commit `640b657`) avec :
  - API publique Hono + Zod + SQL paramétré + OpenAPI 3.1.0 + documentation Scalar figée (`@1.89.0`).
  - Index inversé `search_tokens` par préfixe (recherche rapide, faible consommation de lectures D1).
  - Purge automatique bornée (GC) des vieilles révisions D1, exports R2 obsolètes et logs `sync_runs` > 90 jours.
  - Moteur de synchronisation corrigé pour **tourner en streaming** (< 512 Mo RAM) et envoyer des **`INSERT` multi-lignes paramétrés** compatibles avec l’API HTTPS Cloudflare D1.
  - Tests validés : `typecheck`, `build`, `17/17` tests unitaires & intégration, `3/3` tests sur les 11 vrais fichiers BDPM.
- **Cloudflare (en ligne, Europe `weur`)** :
  - Site & API : **`https://openbdpm.korch.app`** (toutes les pages HTTP 200 ; `/v1/medicaments` renvoie `503` tant que la base n’est pas encore remplie).
  - Base D1 : **`openbdpm`** (`c32b226f-fea5-4241-bf4b-1be272633b18`), migrations `0001_init.sql` et `0002_search_tokens.sql` appliquées.
  - Stockage privé R2 : **`openbdpm-raw`** (les **11 fichiers bruts BDPM** y sont déjà archivés).
  - Règle anti-spam **Rate Limiting** gratuite configurée sur `korch.app`.
  - Clés d’accès créées (à garder hors Git) : token D1 (`Account → D1 → Edit`) et clés S3 R2 (`openbdpm-raw`, `Object Read & Write`).

---

## ⏳ Ce qu’il reste à faire

### 1. Couper Google Cloud (pour ne plus relancer l’ancienne image)
Dans **Google Cloud Console** → supprimer le projet **`openbdpm-sync`** *(ou lancer `bash deploy/gcp/shutdown-gcp.sh` dans Cloud Shell)*.

### 2. Mettre la synchro automatique sur Scaleway Serverless Jobs (Paris `fr-par`, 0 €)
*(Franchise gratuite vérifiée : **200 000 vCPU-s/mois** + **400 000 Go-s/mois** ; notre job horaire consomme < 2 %.)*

1. **Créer un compte/projet Scaleway** et un namespace **Container Registry** public nommé `openbdpm` (75 Go gratuits — l’image Docker ne contient aucun secret).
2. **Installer Docker léger sur le Mac** :
   ```bash
   brew install colima docker
   colima start
   ```
   *(Ou installer OrbStack.)*
3. **Construire et envoyer l’image (en `linux/amd64`)** :
   ```bash
   docker login rg.fr-par.scw.cloud -u nologin --password-stdin <<< "$SCW_SECRET_KEY"
   docker build --platform linux/amd64 -f deploy/gcp/Dockerfile -t rg.fr-par.scw.cloud/openbdpm/sync:v1 .
   docker push rg.fr-par.scw.cloud/openbdpm/sync:v1
   ```
4. **Créer le Serverless Job `openbdpm-sync`** (région `fr-par`) :
   - **Image** : `rg.fr-par.scw.cloud/openbdpm/sync:v1`
   - **Ressources** : `1 vCPU`, `512 Mo` (ou `1 Go` pour plus de marge — reste 0 € dans le free tier), timeout `180 s`
   - **Cron** : `17 * * * *` (UTC)
   - **Variables d’environnement** :
     - `CLOUDFLARE_ACCOUNT_ID` = `cdf9db9a23b14b3dceb9142515e1d40e`
     - `CLOUDFLARE_D1_DATABASE_ID` = `c32b226f-fea5-4241-bf4b-1be272633b18`
     - `CLOUDFLARE_D1_API_TOKEN` = *(ton token D1)*
     - `R2_ENDPOINT` = `https://cdf9db9a23b14b3dceb9142515e1d40e.r2.cloudflarestorage.com`
     - `R2_BUCKET` = `openbdpm-raw`
     - `R2_ACCESS_KEY_ID` = *(ta clé R2)*
     - `R2_SECRET_ACCESS_KEY` = *(ton secret R2)*
     - `D1_DAILY_WRITE_BUDGET` = `85000`
     - `D1_DAILY_READ_BUDGET` = `4000000`
     - `MAX_RUN_DURATION_MS` = `150000`

*(Note : si un ancien verrou D1 expiré traîne de l’essai GCP, il sera ignoré automatiquement au démarrage.)*

### 3. Vérifier le premier chargement (~5 jours automatiques à 0 €) et l’ouverture
1. Lancer une **1ʳᵉ exécution manuelle** sur Scaleway → doit finir en `paused_budget` (~85 000 écritures D1).
2. Vérifier qu’un **déclenchement automatique `:17` UTC** s’est bien exécuté.
3. Au bout de **~5 jours** (398 178 écritures initiales réparties sur D1 Free), vérifier :
   - `https://openbdpm.korch.app/v1/status` → `etat: "ok"`, `versionActive: 1`
   - `https://openbdpm.korch.app/v1/medicaments?search=doliprane` → HTTP `200`
   - `https://openbdpm.korch.app/v1/medicaments/60234100` → HTTP `200`
   - `https://openbdpm.korch.app/v1/export?format=sqlite` → téléchargement OK

---

## Alternative ultra-simple (sans Docker ni cloud de synchro)
Tu peux aussi remplir/mettre à jour la base directement depuis ton Mac ou un petit VPS en renseignant `.env` (ignoré par Git) et en lançant `npm run sync`.
