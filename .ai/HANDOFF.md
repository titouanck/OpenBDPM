# OpenBDPM — passation du 01/01/2027 (en production)
- **En ligne** `https://openbdpm.korch.app` — Worker `7d35e004-dcb5-470d-b5cc-a551f7d64f3c`, D1 **rév. 4** (`parser_version: 1.1.0`, `previous_rev: 3`). Poussé sur `origin/main` (dépôt public).
- **Fiches par lot (`db.batch`)** : `getFullMedicamentFiche` regroupe les 5 requêtes D1 (fiche + présentations + HAS + dispo + infos) en 1 seul aller-retour (66 ms en MISS sur prod).
- **Fiabilité synchro 30 j & `/v1/qualite`** : `fiabiliteSynchro30j` agrège `sync_runs` (29 réussis, 0 échec, 11 pauses, **100 %**) et s’affiche dans les 6 cartes (3×2) de `/status/`. Clé de cache canonique incrémentée à `_v=5`.
- **Monitoring uptime externe** : workflow GitHub Actions `.github/workflows/uptime.yml` (`*/5 * * * *`, `permissions: {}`, aucun commit) vérifie HTTP 200 et `data.etat === 'ok'` sur `/v1/status`.
- **Migration D1 `0003_cost_hardening.sql`** appliquée (786 ms) : `pres_flags`, 9 index ciblés, `avis_has_levels` PK, singleton `service_guard` (`normal`).
- **Synchro Scaleway `sync:v1.1.1`** : `close` par lot `json_each`, concurrence D1 HTTP = 8, zéro faux événement dans `changes` si `filesChanged === 0`. Secrets `CLOUDFLARE_D1_API_TOKEN` et `R2_SECRET_ACCESS_KEY` dans Scaleway Secret Manager (`version: latest`).
- **Gains actifs** : 0 ligne D1 lue sur `/v1/substances`, `/v1/generiques`, `/v1/disponibilites`, `/v1/ruptures` ; `caches.default` canonique ; `activeContext` en RAM 30 s ; ETag 304 sur `/v1/export` ; rate-limit min+jour différencié.
- **Alertes Cloudflare** : 3 politiques `billing_budget_alert` actives sur `chevrier.titouan@gmail.com` (`0.01–0.10 $` et `10–100 $`). Règle WAF existante sur `korch.app` non modifiée.
- **Note** : `.ai/archives/` et `releases/` non suivis, intacts. Plafond `D1_DAILY_WRITE_BUDGET=1000000` inchangé sur Scaleway (à revoir avant retour au plan Free ~30/01/2027).
