#!/usr/bin/env bash
# Procédure d'arrêt d'urgence de la synchronisation GCP (stoppe toute consommation).
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:?Définir GCP_PROJECT_ID}"
REGION="${GCP_REGION:-europe-west1}"

gcloud scheduler jobs pause openbdpm-sync-hourly --location="${REGION}" --project="${PROJECT_ID}" || true
echo "Planificateur Cloud Scheduler mis en pause. L'API publique Cloudflare continue de servir la dernière version valide."
echo "Pour supprimer complètement les ressources GCP payantes :"
echo "  gcloud scheduler jobs delete openbdpm-sync-hourly --location=${REGION} --project=${PROJECT_ID}"
echo "  gcloud run jobs delete openbdpm-sync --region=${REGION} --project=${PROJECT_ID}"
