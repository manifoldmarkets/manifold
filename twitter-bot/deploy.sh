#!/bin/bash
# Deploys the AskManifold bot to Cloud Run, in its own Google Cloud project (askmanifold-bot).
# Usage: ./deploy.sh dev   (markets go to dev.manifold.markets, service "askmanifold-dev")
#        ./deploy.sh prod  (markets go to manifold.markets,     service "askmanifold-prod")
#
# Sign in first as moderation@manifold.markets:  gcloud auth login
#
# Keys come from Secret Manager in the askmanifold-bot project (create these once):
#   X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET   (the @AskManifold X app)
#   ACCOUNTS_DEV, ACCOUNTS_PROD   who can use it, and the Manifold account each person's markets
#                                 go on, as JSON: {"TestManifold": "<Manifold API key>", ...}
# Optional: STRANGER_REPLY="..." ./deploy.sh dev  sets what people who aren't on the list are told,
# once per account. Unset (the default) = the bot says nothing to them.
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
      ACCOUNTS_SECRET=ACCOUNTS_DEV ;;
    prod)
      MANIFOLD_API_URL=https://api.manifold.markets
      ACCOUNTS_SECRET=ACCOUNTS_PROD ;;
    *)
      echo "Invalid environment; must be dev or prod."
      exit 1
esac

# Build only what's saved in git, so unsaved edits never end up deployed by accident.
if [ -n "$(git status --porcelain -- . 2>/dev/null)" ]; then
  echo "There are unsaved (uncommitted) changes in this folder. Commit or discard them, then deploy."
  exit 1
fi

gcloud builds submit . --tag ${IMAGE} --project ${PROJECT} --quiet

gcloud run deploy askmanifold-${ENV} --quiet \
       --image ${IMAGE} \
       --project ${PROJECT} \
       --region ${REGION} \
       --service-account ${SERVICE_ACCOUNT} \
       --set-env-vars "^|^MANIFOLD_API_URL=${MANIFOLD_API_URL}|LONG_POSTS=${LONG_POSTS:-true}|REPLY_MODE=${REPLY_MODE:-quote}|DRY_RUN=false|STRANGER_REPLY=${STRANGER_REPLY:-}" \
       --set-secrets X_API_KEY=X_API_KEY:latest,X_API_SECRET=X_API_SECRET:latest,X_ACCESS_TOKEN=X_ACCESS_TOKEN:latest,X_ACCESS_SECRET=X_ACCESS_SECRET:latest,ACCOUNTS=${ACCOUNTS_SECRET}:latest,ANTHROPIC_API_KEY=${ANTHROPIC_SECRET} \
       --cpu 1 \
       --memory 512Mi \
       --min-instances 1 \
       --max-instances 1 \
       --no-cpu-throttling
