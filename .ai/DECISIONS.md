# Decisions (ADR)

## 2026-12-28 — Architecture 0 €/mois Cloudflare + MVCC atomique
- Lecture publique sur Cloudflare Workers + D1 + exports R2 pré-générés ; publication atomique via `active_pointer.active_rev` (jamais d’API partielle exposée) et index inversé `search_tokens` (PK sans index secondaire) pour diviser les lectures D1 par ~100.

## 2026-12-31 — Migration du job de synchro GCP → Scaleway Serverless Jobs
- Cloud Shell (`docker push` connection refused) et Cloud Build (IAM) bloquaient le déploiement sur GCP. Migration vers Scaleway Serverless Jobs (`fr-par`, Free Tier 200k vCPU-s + 400k GB-s/mois, Registry public 75 Go gratuits) avec cron intégré `42 * * * *` UTC.

## 2026-12-31 — Remplissage initial D1 étalé sur 5 jours (plafond 85k/jour)
- Le chargement initial demande ~398 200 écritures D1 vs quota gratuit de 100 000/jour. Plafond `D1_DAILY_WRITE_BUDGET=85000` avec reprise par curseur dans `sync_progress` pour rester à 0 € (alternativement levable 1 fois via Workers Paid 5 $).

## 2026-12-31 — Plafond D1 relevé à 1 000 000 écritures/jour
- Le plan Cloudflare payant (50 M écritures/mois incluses) rend le plafond de 85 000 inutile pour l'instant. Variable posée sur le job Scaleway, défaut du code inchangé (85 000). À rediscuter après la v1, et impérativement avant un retour au plan gratuit (~30/01/2027).

## 2027-01-01 — Durcissement des coûts D1 sur Cloudflare (V1.1, contrat `/v1/*` inchangé)
- Rester sur Cloudflare (pas de VPS) en éliminant les full-table scans : 4 petits catalogues JSON générés sur R2 et mis en RAM d’isolat (0 ligne D1 pour substances/génériques/dispos/ruptures + préfiltre `forme`), masque `pres_flags` sur `medicament_fiches`, tokens `search_tokens` étendus (2 car., `=n:`, `=d:`), table `avis_has_levels` PK, cache `activeContext` (30 s) + `caches.default` canonique sur toutes les routes GET, rate-limit différencié minute+jour UTC, et coupe-circuit `service_guard` via GraphQL D1 Analytics.
