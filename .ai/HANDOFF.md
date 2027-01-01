# OpenBDPM — passation du 01/01/2027 (en production)
- **En ligne** `https://openbdpm.korch.app` — Worker `85c1ad34-d911-4e6d-8352-4e9a3a13a546`, D1 **rév. 4** (`parser_version: 1.1.0`, `previous_rev: 3`). Poussé sur `origin/main` (dépôt public).
- **Monitoring externe Scaleway (0 €)** : Function privée `openbdpm-monitoring/uptime-check` (`fr-par`, Node 24, `de2c12ce-7303-484d-a2c9-c9128711c52b`), cron `*/5 * * * *` (`080eb8f0-8202-45a9-88ff-4ed746147c94`). Workflow GitHub Actions supprimé.
- **Alertes e-mail** : Mailjet (`noreply@korch.app` → `alerts@korch.app`, règle Cloudflare Email Routing `9bef95b3…` vers `chevrier.titouan@gmail.com`). Alerte après 2 échecs consécutifs + e-mail `[RÉTABLI]`, fallback si D1 injoignable (cooldown 30 min). Test d’envoi OK.
- **Migration D1 `0004_uptime_checks.sql`** appliquée (2,27 ms) : tables `uptime_checks` (rétention 35 j) et `uptime_alert_state`.
- **Qualité & page `/status/`** : `GET /v1/qualite` expose `disponibilite30j` et `fiabiliteSynchro30j` (cache canonique `_v=6`), affichés sur les 6 cartes (3×2) de `/status/`.
- **Fiches par lot (`db.batch`)** : `getFullMedicamentFiche` regroupe les 5 requêtes D1 en 1 aller-retour (66 ms en MISS sur prod).
- **Synchro Scaleway `sync:v1.1.1`** : `close` par lot `json_each`, concurrence D1 HTTP = 8, zéro faux changement si `filesChanged === 0`. Secrets `CLOUDFLARE_D1_API_TOKEN` et `R2_SECRET_ACCESS_KEY` dans Scaleway Secret Manager (`version: latest`).
- **Alertes Cloudflare** : 3 politiques `billing_budget_alert` actives sur `chevrier.titouan@gmail.com`. Règle WAF existante sur `korch.app` non modifiée.
- **Note** : `.ai/archives/` et `releases/` non suivis, intacts. Plafond `D1_DAILY_WRITE_BUDGET=1000000` inchangé (à revoir avant retour au plan Free ~30/01/2027). Logo : tuile « cube » reprise de korch.app (`public/assets/logo.svg` en fond de `.brand-mark`, `favicon.png` 96×96), préparée sur `claude/project-thread-hvrbt9`, en attente d’accord pour `main` et le déploiement.
