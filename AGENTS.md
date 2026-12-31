# OpenBDPM — Instructions pour les agents IA

Ce fichier est la source de vérité partagée pour **tout agent IA** intervenant sur ce dépôt (Antigravity, Claude Code, Cursor, Codex, Gemini CLI, etc.).

## 1. Mémoire partagée (obligatoire)

- **Au début de chaque session** : lis [`docs/MEMORY.md`](./docs/MEMORY.md) pour connaître l’état réel de la production, les décisions prises et les tâches en cours.
- **À la fin d’un changement important** (code, infra, déploiement, décision d’architecture) : mets à jour [`docs/MEMORY.md`](./docs/MEMORY.md) de manière concise et datée.
- Ne stocke **jamais** de clés secrètes, mots de passe ou tokens dans Git ou dans `docs/MEMORY.md`.

## 2. Préférences utilisateur

- Répondre en **français**, de manière **simple, claire et concise**, sans jargon inutile.
- Ne **jamais** demander à l’utilisateur de coller une clé secrète dans le chat.
- Ne **jamais** activer de service payant ni modifier d’autres sous-domaines / enregistrements DNS de `korch.app` sans accord explicite.
- Toujours vérifier l’état réel (tests locaux, D1, HTTP) avant d’annoncer qu’une étape est validée.

## 3. Résumé du projet

**OpenBDPM V1** est une API REST publique française, gratuite et sans clé API, accompagnée d’un site de documentation statique, exposant les données officielles de la **Base de Données Publique des Médicaments (BDPM)** :
- **Site & API en production** : `https://openbdpm.korch.app`
- **Code** : licence MIT (`LICENSE`) — dépôt `titouanck/OpenBDM` (`main`).
- **Données** : Licence Ouverte Etalab v1.0, issues **exclusivement** des 11 fichiers `.txt` officiels de `https://base-donnees-publique.medicaments.gouv.fr/telechargement` (aucun scraping de fiches HTML, pas de RCP/notices, pas d’enrichissement clinique externe).
- **Architecture 0 €/mois** :
  - **Lecture publique** : Cloudflare Workers (Hono + Zod) + Cloudflare D1 (`openbdpm`, Europe `WEUR`) + exports pré-générés servis depuis Cloudflare R2 (`openbdpm-raw`, privé). Les requêtes publiques ne contactent jamais le serveur BDPM.
  - **Synchronisation privée** : Scaleway Serverless Jobs (`openbdpm-sync`, région `fr-par`, cron `42 * * * *` UTC) exécutant l’image Docker publique `rg.fr-par.scw.cloud/openbdpm/sync:v1` (`linux/amd64`, `node:24-alpine`).

## 4. Structure du dépôt

- `src/shared/` : constantes BDPM, parsers des 11 fichiers (UTF-8 / Windows-1252), normalisation, dosage, schémas Zod, spécification OpenAPI 3.1.0.
- `src/worker/` : Worker Cloudflare (`index.ts`, `db.ts`), requêtes SQL MVCC paramétrées, recherche par préfixe (`search_tokens`), streaming R2, rate limiting, Cache API versionné.
- `src/sync/` : moteur de synchro streaming (`engine.ts`), client D1 HTTP multi-lignes (`d1-client.ts`, max 95 paramètres par requête), stockage R2 S3 (`storage.ts`), génération des exports JSON/CSV-ZIP/SQLite (`exports.ts`), CLI (`cli.ts`).
- `public/` : site statique (`/`, `/docs/`, `/playground/`, `/status/`, `/changelog/`).
- `migrations/` : `0001_init.sql` (schéma MVCC) et `0002_search_tokens.sql` (index inversé de recherche).
- `deploy/gcp/Dockerfile` : Dockerfile multi-stage `node:24-alpine` utilisé pour l’image Scaleway (le dossier `deploy/gcp/` contient les anciens scripts GCP conservés à titre d’archive).
- `docs/` :
  - `MEMORY.md` : **mémoire partagée vivante** (état de prod, journal des sessions, décisions).
  - `bdpm-mapping.md` : mapping complet des 11 fichiers BDPM et anomalies connues.
  - `costs-and-architecture.md` : architecture détaillée et budgets gratuits.
  - `restore-guide.md` : procédure de restauration / rollback.

## 5. Commandes principales

```bash
npm run typecheck          # Vérification TypeScript (worker + sync)
npm run build              # Build du moteur de synchro (dist/)
npm test                   # Tests unitaires & intégration (17 tests)
npm run test:real          # Tests sur les 11 vrais fichiers BDPM (.bdpm-data/raw/)
npm run deploy:dry-run     # Dry-run du bundle Cloudflare Worker
npx wrangler deploy        # Déploiement du Worker sur openbdpm.korch.app
```

Pour reconstruire et pousser l’image Docker de synchro sur Scaleway (en `linux/amd64`) :
```bash
docker build --platform linux/amd64 -f deploy/gcp/Dockerfile -t rg.fr-par.scw.cloud/openbdpm/sync:v1 .
docker push rg.fr-par.scw.cloud/openbdpm/sync:v1
```
