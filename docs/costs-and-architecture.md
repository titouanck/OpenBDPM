# Architecture D1 et chiffrage historique sur 31 jours

> **Mise à jour du 31 décembre 2026** — Les estimations ci-dessous décrivent le projet initial sur GCP. Le job en service est `openbdpm-sync` sur Scaleway en région `fr-par`. Pour suspendre les contrôles horaires, intervenir sur son déclencheur `hourly-sync`. Les scripts GCP ne pilotent pas ce job.
>
> La simulation locale de l’import sous-estime les écritures distantes. Utiliser les métriques D1 en production pour dimensionner un nouvel import. Le job vise 85 000 écritures et 4 millions de lectures par jour. Ces seuils internes ne couvrent ni les lectures de l’API publique ni les autres projets du compte. Les chiffres ci-dessous ne constituent pas une garantie de coût.

> Tous les chiffres de volume proviennent de l’audit réel du **28 décembre 2026** sur les 11 fichiers BDPM (**164 277 lignes physiques**).
> Les tarifs unitaires correspondent aux grilles publiques **Cloudflare Free / R2** et **Google Cloud Tier 1 (`europe-west1`)** consultées en décembre 2026, **sans aucun crédit promotionnel**.

---

## 1. Comparatif D1 : fiches regroupées vs tout-relationnel

Sur **Cloudflare D1 Free**, la contrainte critique est le plafond de **100 000 écritures/jour** (index secondaires compris). Un lot SQL (`batch`) ne réduit **pas** le nombre de lignes facturées.

| Approche | Lignes insérées (initial) | Facteur index moyen | Écritures D1 initiales estimées | Durée import initial (à 85 000 écr./j) |
|---|---|---|---|---|
| Tout-relationnel (11 tables + tables de jointure) | ~164 000+ | ~3,5 à 4,5 (clés + index de filtre/recherche) | ~650 000 – 800 000 | **8 à 10 jours** |
| **OpenBDPM V1 (MVCC + fiches par CIS + index inversé `search_tokens`)** | ~258 000 lignes utiles (dont 109 788 tokens) | ~1,54 (index minimaux) | **398 178 (mesuré sur l’import réel)** | **5 jours** |

**Choix retenu :** fiches regroupées par CIS + index inversé par préfixe `search_tokens(token, cis, valid_from_rev)` sans index secondaire (`writeFactor = 1`) dans D1. Ce choix maximise les lectures gratuites (une recherche lit ~50–200 lignes au lieu de scanner 15 884 fiches → **> 20 000 recherches gratuites/jour** au lieu d’~150) et conserve un **export SQLite relationnel propre 11 tables** pour les développeurs.

La synchronisation respecte `D1_DAILY_WRITE_BUDGET=85000` (15 000 écritures/j de marge pour le reste du compte), sauvegarde son curseur avant épuisement ou avant 150 s d’exécution, et exécute en fin de cycle une **purge automatique bornée (GC)** des anciennes révisions (`<= min(active_rev, previous_rev)`), des exports R2 obsolètes et des `sync_runs` de plus de 90 jours (sans jamais supprimer les bruts `raw/sha256/*` ni `previous_rev`).

---

## 2. Estimation de coût sur 31 jours (objectif 0 € sans crédit)

Hypothèses : 1 exécution/heure (`17 * * * *` UTC) = **744 cycles / 31 jours**, `europe-west1` (Tier 1), 1 vCPU, 512 Mio RAM, facturation à la tranche de 100 ms.

### 2.1 Google Cloud (synchronisation privée)

| Poste | Import initial (4 j) | Cycle inchangé (~713/mois) | Mise à jour majeure (1/mois) | Total / 31 j | Franchise gratuite mensuelle | Coût estimé |
|---|---|---|---|---|---|---|
| Cloud Run Jobs — CPU (1 vCPU) | ~5 × 60 s = 300 s | ~713 × 5 s = 3 565 s | ~150 s | ~4 015 vCPU-s | 240 000 vCPU-s/mois | **0,00 €** |
| Cloud Run Jobs — Mémoire (512 Mio) | ~120 GiB-s | ~1 783 GiB-s | ~75 GiB-s | ~1 978 GiB-s | 450 000 GiB-s/mois | **0,00 €** |
| Cloud Scheduler (1 job) | — | 1 job | — | 1 job | 3 jobs/mois (compte fact.) | **0,00 €** |
| Artifact Registry (image ~140 Mio, 2 gardées) | ~280 Mio | ~280 Mio | ~280 Mio | ~0,28 GiB-mois | 0,5 GiB-mois | **0,00 €** |
| Secret Manager (6 secrets, 1 version active) | 6 versions | ~4 464 accès | ~6 accès | 6 versions, ~4 500 accès | 6 versions, 10 000 accès/mois | **0,00 €** |
| Egress GCP → Cloudflare (R2 + D1 HTTPS) | ~60 Mio | ~10 Mio | ~60 Mio | ~0,13 GiB | 1 GiB/mois (Tier 1) | **0,00 €** |
| Cloud Logging | < 5 Mio | < 50 Mio | < 10 Mio | < 0,07 GiB | 50 GiB/mois | **0,00 €** |
| Cloud Monitoring (alerte) | métriques natives | métriques natives | métriques natives | gratuit | métriques plateforme incluses | **0,00 €** |

### 2.2 Cloudflare (API publique + stockage privé R2)

| Poste | Import initial | Cycle inchangé | Mise à jour majeure | Total / 31 j | Franchise gratuite | Coût estimé |
|---|---|---|---|---|---|---|
| D1 — Écritures | ~398 178 (étalé sur 5 j) | ~5 écr./cycle (suivi) | ~15 000 – 80 000 (diff) | < 85 000/j | 100 000/j | **0,00 €** |
| D1 — Lectures | ~450 000 | ~200/cycle | ~250 000 | << 5 M/j (recherche indexée) | 5 000 000/j | **0,00 €** |
| D1 — Stockage | ~150 Mo | ~150 Mo | ~190 Mo (MVCC 2 rev., purge auto) | ~0,19 Go | 5 Go (max 500 Mo/DB) | **0,00 €** |
| R2 — Stockage (bruts SHA-256 + exports) | ~75 Mo | ~75 Mo | ~150 Mo | ~0,15 Go | 10 Go-mois | **0,00 €** |
| R2 — Opérations Class A (writes) | ~20 | ~2/cycle | ~20 | ~1 500 | 10 M/mois | **0,00 €** |
| R2 — Opérations Class B (reads) | ~20 | ~15/cycle | ~100 | variable trafic | 100 M/mois | **0,00 €** |
| R2 — Egress public (exports) | — | — | — | illimité | **0 € toujours** | **0,00 €** |
| Workers (API + Static Assets) | — | — | — | trafic public | 100 000 req./j | **0,00 €** |

> **Point de vigilance :** Si un jour la base D1 dépasse 100 000 écritures/jour en pointe ou si le trafic public dépasse 100 000 requêtes/jour, il faudra alors envisager **Workers Paid ($5/mois)** (non activé). Un dépassement Secret Manager (au-delà de 6 versions actives si d’autres projets partagent le compte) coûte ~$0,06/version/mois : détruire immédiatement les anciennes versions lors des rotations.
> **Crédits Google AI Pro :** non inclus dans le calcul ci-dessus (objectif 0 € sans crédit promotionnel). Si vous activez des crédits éligibles sur votre compte de facturation, ils s’appliquent uniquement en déduction éventuelle de futurs dépassements.

---

## 3. Garde-fous budgétaires

- **Alerte budget GCP** : configurer un budget mensuel à **1 €** avec notifications à 50 % / 90 % / 100 %. **Important :** une alerte de budget ne coupe **pas** la facturation automatiquement.
- **Plafonds de ressources** : `tasks=1`, `parallelism=1`, `max-retries=0`, `timeout=180s`, `keepCount=2` sur Artifact Registry.
- **Protection en bordure (Cloudflare gratuit)** : en production, activer la **règle gratuite Rate Limiting** Cloudflare (ex. `/v1/*`, 90 req./min/IP) pour bloquer les abus avant même d’exécuter le Worker et de consommer le quota gratuit.
- **Procédure d’arrêt immédiat** : exécuter `deploy/gcp/shutdown-gcp.sh` (met Cloud Scheduler en pause immédiatement ; l’API Cloudflare continue de servir la dernière version valide sans interruption).
