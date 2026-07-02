#!/usr/bin/env bash
# Deploy claude-relay to Google Cloud Run.
#
#   GCP_PROJECT=my-project ANTHROPIC_API_KEY=sk-ant-... ./deploy.sh
#
# Stores the real Anthropic key + a generated RELAY_TOKEN in Secret Manager,
# grants the Cloud Run runtime service account read access, deploys, and prints
# the exact client config. Re-runs are idempotent (adds secret versions, redeploys).
set -euo pipefail
cd "$(dirname "$0")"

: "${GCP_PROJECT:?set GCP_PROJECT (your Google Cloud project id)}"
: "${ANTHROPIC_API_KEY:?set ANTHROPIC_API_KEY (the real Anthropic key to hold server-side)}"
REGION="${REGION:-us-central1}"        # e.g. asia-northeast1 for lower latency from East Asia
SERVICE="${SERVICE:-claude-relay}"
MIN_INSTANCES="${MIN_INSTANCES:-0}"    # set 1 to avoid cold-start latency on the first request
RELAY_TOKEN="${RELAY_TOKEN:-$(openssl rand -hex 24)}"

echo "==> project=$GCP_PROJECT region=$REGION service=$SERVICE"
gcloud config set project "$GCP_PROJECT" >/dev/null
gcloud services enable run.googleapis.com secretmanager.googleapis.com cloudbuild.googleapis.com >/dev/null

put_secret() { # name, value
  if gcloud secrets describe "$1" >/dev/null 2>&1; then
    printf '%s' "$2" | gcloud secrets versions add "$1" --data-file=- >/dev/null
  else
    printf '%s' "$2" | gcloud secrets create "$1" --data-file=- --replication-policy=automatic >/dev/null
  fi
}
echo "==> writing secrets to Secret Manager"
put_secret claude-relay-anthropic-key "$ANTHROPIC_API_KEY"
put_secret claude-relay-token "$RELAY_TOKEN"

PROJ_NUM=$(gcloud projects describe "$GCP_PROJECT" --format='value(projectNumber)')
RUNTIME_SA="${PROJ_NUM}-compute@developer.gserviceaccount.com"
for s in claude-relay-anthropic-key claude-relay-token; do
  gcloud secrets add-iam-policy-binding "$s" \
    --member="serviceAccount:${RUNTIME_SA}" --role=roles/secretmanager.secretAccessor >/dev/null 2>&1 || true
done

echo "==> deploying to Cloud Run"
gcloud run deploy "$SERVICE" \
  --source . \
  --region "$REGION" \
  --allow-unauthenticated \
  --min-instances="$MIN_INSTANCES" \
  --max-instances=3 \
  --cpu=1 --memory=256Mi \
  --timeout=3600 \
  --set-secrets=ANTHROPIC_API_KEY=claude-relay-anthropic-key:latest,RELAY_TOKEN=claude-relay-token:latest

URL=$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')
echo
echo "✓ Relay live: $URL"
echo
echo "Point your client at it (the RELAY_TOKEN replaces your key on the client side):"
echo "  ANTHROPIC_BASE_URL=$URL"
echo "  ANTHROPIC_API_KEY=$RELAY_TOKEN"
echo
echo "Smoke test:"
echo "  curl -sS $URL/v1/messages -H 'x-api-key: $RELAY_TOKEN' -H 'anthropic-version: 2023-06-01' \\"
echo "    -H 'content-type: application/json' \\"
echo "    -d '{\"model\":\"claude-sonnet-4-6\",\"max_tokens\":16,\"messages\":[{\"role\":\"user\",\"content\":\"say hi\"}]}'"
