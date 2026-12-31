# OpenBDPM

API REST française **gratuite, sans compte ni clé**, construite à partir des 11 fichiers officiels de la [Base de Données Publique des Médicaments (BDPM)](https://base-donnees-publique.medicaments.gouv.fr/telechargement).

Avec un code CIS, la fiche est accessible directement. La recherche par nom permet de retrouver ce code.

```bash
curl "https://openbdpm.korch.app/v1/medicaments?search=doliprane"
curl "https://openbdpm.korch.app/v1/medicaments/60234100"
```

> **Service indépendant** : aucune caution officielle de l’ANSM, de la HAS ou de l’Assurance Maladie.
> OpenBDPM ne vérifie pas une ordonnance et l’absence de signalement de rupture ne garantit aucun stock.

---

## Architecture

- **Public (Cloudflare Workers + Static Assets + D1 + R2 privé)** : API Hono/Zod en TypeScript strict, SQL paramétré MVCC (`active_pointer` atomique), index inversé `search_tokens` par préfixe, purge automatique des anciennes révisions, OpenAPI 3.1.0, documentation Scalar figée (`@1.89.0`), playground, statut temps réel.
- **Synchronisation privée** sur Scaleway Serverless Jobs en `fr-par`, toutes les heures à la minute 42. Le job `openbdpm-sync` publie les données après validation des fichiers et des exports.
- **GitHub** : code source uniquement (aucun GitHub Actions, webhook ou stockage de données).

Voir aussi :
- [docs/bdpm-mapping.md](docs/bdpm-mapping.md) — audit réel des 11 fichiers BDPM et divergences PDF/données.
- [docs/costs-and-architecture.md](docs/costs-and-architecture.md) — comparatif D1 et estimation historique du déploiement GCP.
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
npm run build         # build TypeScript du job Scaleway
npm run deploy:dry-run
node scripts/check-public.mjs  # contrôle en lecture de la production, après déploiement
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

### Scaleway (synchronisation privée)

Le Dockerfile historique est dans `deploy/gcp/`. Construire pour `linux/amd64`, utiliser un tag de version distinct et tester l’image avant de mettre à jour le job existant. Ne pas relancer les scripts GCP.

```bash
docker build --platform linux/amd64 -f deploy/gcp/Dockerfile -t openbdpm-sync:local .
```

## Licences

- **Code source** : licence **MIT** (voir [LICENSE](LICENSE)).
- **Données pharmaceutiques** : **Licence Ouverte Etalab v1.0 (octobre 2011)** — source obligatoire : [BDPM](https://base-donnees-publique.medicaments.gouv.fr/).
