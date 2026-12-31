# Handoff

- **Date / Agent** : 2026-12-31 / Antigravity
- **Dernier état** : Production déployée (`https://openbdpm.korch.app`, D1 `openbdpm`, R2 `openbdpm-raw`, Scaleway Serverless Job `openbdpm-sync` sur cron `42 * * * *` UTC). Premier run réussi (`66 864 / 398 200` écritures, `15 884/15 884` `medicament_fiches`, curseur `tableIndex: 1, rowOffset: 4800`). Bug de reprise en milieu de table corrigé et poussé (`rg.fr-par.scw.cloud/openbdpm/sync:v1`).
- **Vérifications** : `typecheck`, `build`, `npm test` (18/18), `npm run test:real` (3/3), HTTP 200 sur `/`, `/docs/`, `/v1/status`, `/openapi.json`, D1 sans verrou actif, `colima` arrêté.
- **Prochaine étape** : Laisser le cron Scaleway finir le remplissage initial gratuit (~85k écritures/jour) jusqu’au **4 janvier 2027 matin**, puis vérifier `GET /v1/status` (`etat: "ok"`, `versionActive: 1`), `?search=doliprane`, `/v1/medicaments/60234100` et `/v1/export?format=sqlite` (+ supprimer l’ancien projet GCP `openbdpm-sync`).
