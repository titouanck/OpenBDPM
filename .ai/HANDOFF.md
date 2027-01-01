# OpenBDPM — passation du 01/01/2027 (branche `feat/hardening-d1-costs`)
- **En ligne inchangé** : `https://openbdpm.korch.app` (rév. 2, Worker `991ef2b4...`, non redéployé).
- **Branche `feat/hardening-d1-costs`** (non poussée) : durcissement complet V1.1 des coûts D1 sans casser `/v1/*`.
- **Schéma** : `migrations/0003_cost_hardening.sql` (`pres_flags` backfillé, 9 index ciblés, table `avis_has_levels` PK, singleton `service_guard`).
- **Synchro** : `PARSER_VERSION=1.1.0`, 4 catalogues R2 (`substances`, `generiques`, `disponibilites`, `formes`), `search_tokens` étendu (2 car., `=n:`, `=d:`), `avis_has_levels`, GC catalogues, `src/sync/guard.ts` + CLI `sync:guard`.
- **Worker** : cache mémoire `activeContext` (30 s), catalogues R2 en RAM+edge (**0 ligne D1** sur substances/génériques/dispos/ruptures), `caches.default` canonique partout (ignore params inconnus), ETag 304 exports, `pres_flags`, `avis_has_levels`, `min2FilterText` sur search/substance, rate-limit min+jour différencié (`detail` 300/min, `search` 60/min, `export` 10/min, `list` 90/min), mode `degraded_readonly`.
- **Validé** : `typecheck`, `build`, `npm test` (33/33), `npm run test:real` (9/9 sur 11 fichiers BDPM réels), `deploy:dry-run` (157,84 KiB gzip).
- **À faire pour mise en prod (après accord)** : 1) `npm run db:migrate:remote`, 2) build/push image Docker Scaleway + maj env vars, 3) premier cycle sync (`PARSER_VERSION=1.1.0` force la rév. suivante avec catalogues R2), 4) `npx wrangler deploy`, 5) vérifier `/v1/status` + alerte budget Cloudflare + règle WAF rate-limit gratuite.
- **Note** : `.ai/archives/` et `releases/` non suivis, intacts. `z.record(z.string(), ...)` corrigé dans `src/shared/schemas.ts` (compatible Zod 3 & 4).
