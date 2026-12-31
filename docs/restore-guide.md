# Guide de restauration et d’exploitation

## 1. Rollback instantané d’une version publiée

Si une révision nouvellement publiée présente une anomalie après bascule :

```bash
# En local (base Wrangler locale)
npm run sync:rollback

# Ou sur D1 distante (en renseignant les variables Cloudflare d'environnement)
npm run sync:rollback
```

Le rollback effectue **un seul `UPDATE` atomique** sur `active_pointer` pour remettre `previous_rev` comme `active_rev`. Les lecteurs ne sont jamais interrompus et aucune donnée de la version précédente n’est supprimée avant son remplacement.

## 2. Rejeu hors ligne depuis les bruts archivés

1. Placer les 11 fichiers `.txt` BDPM d’un instantané archivé (issus de R2 `raw/sha256/*.bin` ou de `.bdpm-data/raw/`) dans un dossier local (ex. `.bdpm-data/raw`).
2. Vérifier le rapport d’audit sans écrire en base :
   ```bash
   npm run audit:bdpm
   ```
3. Rejouer l’import complet hors ligne :
   ```bash
   LOCAL_RAW_DIR=.bdpm-data/raw npm run sync:replay
   ```

## 3. Vérifier l’état de synchronisation et le budget D1

```bash
npm run sync:status
```

Affiche `active_pointer`, `sync_state`, la consommation quotidienne enregistrée dans `d1_usage_daily` et les 10 dernières exécutions dans `sync_runs`.

## 4. Panne de la BDPM ou arrêt du cron

- En cas d’indisponibilité de `base-donnees-publique.medicaments.gouv.fr`, le job échoue proprement, conserve la dernière révision valide et incrémente `consecutive_failures`.
- L’API publique **continue de servir** la dernière révision valide.
- `/v1/status` (jamais mis en cache) calcule le retard en temps réel et passe automatiquement en `etat: "degrade"` après **2 cycles horaires manqués (> 130 min)**.
- Pour suspendre la synchronisation, désactiver le déclencheur `hourly-sync` du job Scaleway `openbdpm-sync` en région `fr-par`.
