#!/bin/bash
# Deploys the AskManifold bot to Cloud Run, in its own Google Cloud project (askmanifold-bot).
# Usage: ./deploy.sh dev   (markets go to dev.manifold.markets, service "askmanifold-dev")
#        ./deploy.sh prod  (markets go to manifold.markets,     service "askmanifold-prod")
#
# Sign in first as moderation@manifold.markets:  gcloud auth login
#
# Keys come from Secret Manager in the askmanifold-bot project (create these once):
#   X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET   (the @AskManifold X app)
#   MANIFOLD_API_KEY_DEV, MANIFOLD_API_KEY_PROD                (the account that creates the markets)
# The Anthropic key is Manifold's shared ANTHROPIC_API_KEY secret in dev-mantic-markets,
# which the bot's service account has been given read access to.
set -euo pipefail

PROJECT=askmanifold-bot
REGION=us-central1
SERVICE_ACCOUNT=askmanifold-bot@askmanifold-bot.iam.gserviceaccount.com
IMAGE=${REGION}-docker.pkg.dev/${PROJECT}/builds/twitter-bot
ANTHROPIC_SECRET=projects/134303100058/secrets/ANTHROPIC_API_KEY:latest

ENV=${1:-dev}
case $ENV in
    dev)
      MANIFOLD_API_URL=https://api.dev.manifold.markets
      MANIFOLD_KEY_SECRET=MANIFOLD_API_KEY_DEV
      ALLOWED_USERNAME=${ALLOWED_USERNAME:-TestManifold} ;;
    prod)
      MANIFOLD_API_URL=https://api.manifold.markets
      MANIFOLD_KEY_SECRET=MANIFOLD_API_KEY_PROD
      ALLOWED_USERNAME=${ALLOWED_USERNAME:?set ALLOWED_USERNAME for prod} ;;
    *)
      echo "Invalid environment; must be dev or prod."
      exit 1
esac

# Build only what's saved in git, so unsaved edits never end up deployed by accident.
if [ -n "$(git status --porcelain -- . 2>/dev/null)" ]; then
  echo "There are unsaved (uncommitted) changes in this folder. Commit or discard them, then deploy."
  exit 1
fi

gcloud builds submit . --tag ${IMAGE} --project ${PROJECT}

gcloud run deploy askmanifold-${ENV} \
       --image ${IMAGE} \
       --project ${PROJECT} \
       --region ${REGION} \
       --service-account ${SERVICE_ACCOUNT} \
       --set-env-vars MANIFOLD_API_URL=${MANIFOLD_API_URL},ALLOWED_USERNAME=${ALLOWED_USERNAME},DRY_RUN=false \
       --set-secrets X_API_KEY=X_API_KEY:latest,X_API_SECRET=X_API_SECRET:latest,X_ACCESS_TOKEN=X_ACCESS_TOKEN:latest,X_ACCESS_SECRET=X_ACCESS_SECRET:latest,MANIFOLD_API_KEY=${MANIFOLD_KEY_SECRET}:latest,ANTHROPIC_API_KEY=${ANTHROPIC_SECRET} \
       --cpu 1 \
       --memory 512Mi \
       --min-instances 1 \
       --max-instances 1 \
       --no-allow-unauthenticated \
       --no-cpu-throttling
