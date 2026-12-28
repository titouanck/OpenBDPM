# OpenBDPM

API REST française **gratuite, sans compte ni clé**, construite à partir des 11 fichiers officiels de la [Base de Données Publique des Médicaments (BDPM)](https://base-donnees-publique.medicaments.gouv.fr/telechargement).

Un développeur peut rechercher un médicament puis ouvrir sa fiche complète en **deux requêtes** :

```bash
curl "http://localhost:8787/v1/medicaments?search=doliprane"
curl "http://localhost:8787/v1/medicaments/60234100"
```

> **Service indépendant** : aucune caution officielle de l’ANSM, de la HAS ou de l’Assurance Maladie.
> OpenBDPM ne vérifie pas une ordonnance et l’absence de signalement de rupture ne garantit aucun stock.

---

## Architecture

- **Public (Cloudflare Workers + Static Assets + D1 + R2 privé)** : API Hono/Zod en TypeScript strict, SQL paramétré MVCC (`active_pointer` atomique), index inversé `search_tokens` par préfixe, purge automatique des anciennes révisions, OpenAPI 3.1.0, documentation Scalar figée (`@1.89.0`), playground, statut temps réel.
- **Synchronisation privée (Google Cloud Run Jobs + Cloud Scheduler)** : exécution horaire `17 * * * *` UTC en `europe-west1` (0 retry, OAuth restreint, Secret Manager, aucune URL publique).
- **GitHub** : code source uniquement (aucun GitHub Actions, webhook ou stockage de données).

Voir aussi :
- [docs/bdpm-mapping.md](docs/bdpm-mapping.md) — audit réel des 11 fichiers BDPM et divergences PDF/données.
- [docs/costs-and-architecture.md](docs/costs-and-architecture.md) — comparatif D1 et chiffrage 31 jours (objectif 0 €).
- [docs/restore-guide.md](docs/restore-guide.md) — rollback, rejeu hors ligne et procédure d’urgence.

---

## Commandes locales (sans GitHub)

```bash
# 1. Installation
npm install

# 2. Appliquer la migration D1 locale et générer les types Workers
npm run db:migrate:local
npm run types

# 3. Audit des 11 fichiers bruts placés dans .bdpm-data/raw/
npm run audit:bdpm

# 4. Import local hors ligne (rejeu) ou en ligne
npm run sync:replay   # utilise .bdpm-data/raw/
npm run sync          # télécharge depuis la BDPM officielle

# 5. Vérifier le statut et le budget D1 local
npm run sync:status

# 6. Développement local (API + site statique + Scalar)
npm run dev

# 7. Contrôles qualité
npm run typecheck
npm test              # tests unitaires et d'intégration hors ligne (fixtures)
npm run test:real     # tests séparés sur les 11 vrais fichiers BDPM
npm run build         # build TypeScript du job GCP
npm run deploy:dry-run
```

## Déploiement (à exécuter uniquement après autorisation explicite)

### Cloudflare (API publique)
```bash
npx wrangler d1 create openbdpm
npx wrangler r2 bucket create openbdpm-raw
# Reporter le database_id dans wrangler.jsonc
npm run db:migrate:remote
npm run deploy
```

### Google Cloud (synchronisation privée)
```bash
export GCP_PROJECT_ID="votre-projet-gcp"
export GCP_REGION="europe-west1"
# Créer d'abord les 6 secrets dans Secret Manager (sans les exposer en argument/logs)
bash deploy/gcp/deploy-gcp.sh
```

## Licences

- **Code source** : licence **MIT** (voir [LICENSE](LICENSE)).
- **Données pharmaceutiques** : **Licence Ouverte Etalab v1.0 (octobre 2011)** — source obligatoire : [BDPM](https://base-donnees-publique.medicaments.gouv.fr/).
