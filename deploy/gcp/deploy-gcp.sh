#!/usr/bin/env bash
# Déploiement de la synchronisation privée OpenBDPM sur Google Cloud (région europe-west1).
# Prérequis : gcloud authentifié, facturation associée, APIs activées.
# Aucun secret n'est passé en argument ni stocké dans l'image.
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:?Définir GCP_PROJECT_ID}"
REGION="${GCP_REGION:-europe-west1}"
REPO="openbdpm"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/sync:v1"
JOB_NAME="openbdpm-sync"
SCHEDULER_NAME="openbdpm-sync-hourly"
RUNNER_SA="openbdpm-sync-runner@${PROJECT_ID}.iam.gserviceaccount.com"
INVOKER_SA="openbdpm-scheduler-invoker@${PROJECT_ID}.iam.gserviceaccount.com"

echo "1. Activation des APIs nécessaires..."
gcloud services enable \
  run.googleapis.com \
  cloudscheduler.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  monitoring.googleapis.com \
  --project="${PROJECT_ID}"

echo "2. Dépôt Artifact Registry avec rétention (2 dernières images pour rester < 512 Mio)..."
gcloud artifacts repositories describe "${REPO}" --location="${REGION}" --project="${PROJECT_ID}" >/dev/null 2>&1 || \
  gcloud artifacts repositories create "${REPO}" \
    --repository-format=docker \
    --location="${REGION}" \
    --project="${PROJECT_ID}"

gcloud artifacts repositories set-cleanup-policies "${REPO}" \
  --location="${REGION}" \
  --project="${PROJECT_ID}" \
  --policy=<(cat <<'EOF'
[
  {
    "name": "keep-latest-2",
    "action": { "type": "Keep" },
    "mostRecentVersions": { "keepCount": 2 }
  },
  {
    "name": "delete-old",
    "action": { "type": "Delete" },
    "condition": { "olderThan": "7d" }
  }
]
EOF
)

echo "3. Build & push de l'image Docker..."
docker build -f deploy/gcp/Dockerfile -t "${IMAGE}" .
docker push "${IMAGE}"

echo "4. Comptes de service séparés (moindre privilège)..."
gcloud iam service-accounts describe "${RUNNER_SA}" --project="${PROJECT_ID}" >/dev/null 2>&1 || \
  gcloud iam service-accounts create openbdpm-sync-runner --display-name="OpenBDPM Sync Runner" --project="${PROJECT_ID}"
gcloud iam service-accounts describe "${INVOKER_SA}" --project="${PROJECT_ID}" >/dev/null 2>&1 || \
  gcloud iam service-accounts create openbdpm-scheduler-invoker --display-name="OpenBDPM Scheduler Invoker" --project="${PROJECT_ID}"

for SECRET in cloudflare-account-id cloudflare-d1-database-id cloudflare-d1-api-token r2-endpoint r2-access-key-id r2-secret-access-key; do
  gcloud secrets add-iam-policy-binding "${SECRET}" \
    --member="serviceAccount:${RUNNER_SA}" \
    --role="roles/secretmanager.secretAccessor" \
    --project="${PROJECT_ID}"
done

echo "5. Création / mise à jour du Cloud Run Job (1 tâche, 1 vCPU, 512 Mio, 180s, 0 retry)..."
gcloud run jobs deploy "${JOB_NAME}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --image="${IMAGE}" \
  --service-account="${RUNNER_SA}" \
  --tasks=1 \
  --parallelism=1 \
  --cpu=1 \
  --memory=512Mi \
  --task-timeout=180s \
  --max-retries=0 \
  --set-env-vars="R2_BUCKET=openbdpm-raw,D1_DAILY_WRITE_BUDGET=85000,D1_DAILY_READ_BUDGET=4000000,MAX_RUN_DURATION_MS=150000" \
  --set-secrets="CLOUDFLARE_ACCOUNT_ID=cloudflare-account-id:latest,CLOUDFLARE_D1_DATABASE_ID=cloudflare-d1-database-id:latest,CLOUDFLARE_D1_API_TOKEN=cloudflare-d1-api-token:latest,R2_ENDPOINT=r2-endpoint:latest,R2_ACCESS_KEY_ID=r2-access-key-id:latest,R2_SECRET_ACCESS_KEY=r2-secret-access-key:latest"

echo "6. Autorisation roles/run.invoker limitée à CE job uniquement..."
gcloud run jobs add-iam-policy-binding "${JOB_NAME}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --member="serviceAccount:${INVOKER_SA}" \
  --role="roles/run.invoker"

echo "7. Cloud Scheduler (minute 17 UTC chaque heure, OAuth direct vers jobs.run, 0 retry)..."
RUN_URI="https://run.googleapis.com/v2/projects/${PROJECT_ID}/locations/${REGION}/jobs/${JOB_NAME}:run"
if gcloud scheduler jobs describe "${SCHEDULER_NAME}" --location="${REGION}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  gcloud scheduler jobs update http "${SCHEDULER_NAME}" \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --schedule="17 * * * *" \
    --time-zone="Etc/UTC" \
    --uri="${RUN_URI}" \
    --http-method=POST \
    --oauth-service-account-email="${INVOKER_SA}" \
    --max-retry-attempts=0 \
    --attempt-deadline=60s
else
  gcloud scheduler jobs create http "${SCHEDULER_NAME}" \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --schedule="17 * * * *" \
    --time-zone="Etc/UTC" \
    --uri="${RUN_URI}" \
    --http-method=POST \
    --oauth-service-account-email="${INVOKER_SA}" \
    --max-retry-attempts=0 \
    --attempt-deadline=60s
fi

echo "Déploiement GCP configuré. Vérifiez l'alerte Cloud Monitoring avec deploy/gcp/monitoring-alert.json."
echo "Rappel : une alerte de budget GCP ne coupe pas la facturation ; utilisez deploy/gcp/shutdown-gcp.sh en cas d'urgence."
