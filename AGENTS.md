# AGENTS.md — OpenBDM (OpenBDPM)

Source de vérité unique (Claude, Codex, Antigravity/Gemini, Cursor, Mistral).
Ne rien dupliquer dans les adaptateurs. Rester concis pour économiser les tokens.

## Protocole mémoire (.ai/)
- Avant une tâche non triviale : lire `.ai/HANDOFF.md` (puis `.ai/MEMORY.md` et `.ai/DECISIONS.md` si besoin).
- En fin de session modifiant le code : mettre à jour `.ai/HANDOFF.md` (max 10 lignes). Ajouter dans `.ai/MEMORY.md` ou `.ai/DECISIONS.md` uniquement les pièges durables ou choix structurants.

## Projet
- **Objectif** : API REST publique française, gratuite et sans clé (`https://openbdpm.korch.app`), + site statique de doc exposant les 11 fichiers officiels de la BDPM.
- **Stack** : TypeScript, Cloudflare Workers (Hono + Zod + OpenAPI 3.1), Cloudflare D1 (`openbdpm`, WEUR), Cloudflare R2 privé (`openbdpm-raw`), job de synchro Node 24 Docker sur Scaleway Serverless Jobs (`fr-par`, cron `42 * * * *` UTC).
- **Structure** : `src/shared/` (parsers BDPM, schémas, OpenAPI), `src/worker/` (API MVCC + `search_tokens` + R2 streaming), `src/sync/` (moteur streaming, client D1 HTTP, exports JSON/CSV-ZIP/SQLite), `public/` (site statique), `migrations/` (`0001_init.sql`, `0002_search_tokens.sql`), `deploy/gcp/Dockerfile` (image Scaleway).

## Invariants
- **Source unique** : uniquement les 11 fichiers `.txt` de `https://base-donnees-publique.medicaments.gouv.fr/telechargement` (Licence Ouverte 1.0, code MIT). Zéro scraping HTML, pas de RCP/notices, les requêtes publiques ne contactent jamais la BDPM.
- **Budget 0 €/mois** : ne jamais activer de service payant ni toucher d’autres sous-domaines/DNS de `korch.app` sans accord explicite.
- **Sécurité** : zéro clé/token dans Git ou `.ai/`. Ne jamais demander à l’utilisateur de coller une clé dans le chat.
- **Communication** : français, simple, clair et concis ; toujours vérifier l’état réel (tests, D1, HTTP) avant de valider.

## Commandes
```bash
npm run typecheck          # Vérification TS (worker + sync)
npm run build              # Build sync (dist/)
npm test                   # Tests unitaires & intégration (18 tests)
npm run test:real          # Tests sur les 11 vrais fichiers BDPM (.bdpm-data/raw/)
npm run deploy:dry-run     # Dry-run bundle Worker
npx wrangler deploy        # Déploiement Worker sur openbdpm.korch.app
# Image Docker Scaleway (linux/amd64) :
docker build --platform linux/amd64 -f deploy/gcp/Dockerfile -t rg.fr-par.scw.cloud/openbdpm/sync:v1 .
docker push rg.fr-par.scw.cloud/openbdpm/sync:v1
```
