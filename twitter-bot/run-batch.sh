#!/bin/bash
# Runs every tweet in test-tweets.txt through the drafting step on Google Cloud, with Manifold's
# shared Anthropic key, and saves the results to ~/test-results.md in Cloud Shell.
# Never creates markets or posts anything. It searches the live site for existing markets
# (read-only), since that's where duplicates would be. Run in Cloud Shell from the twitter-bot folder:
#   bash run-batch.sh          (all tests)
#   bash run-batch.sh 59,60    (just those tests)
# Uses the image from the last deploy, so run "git pull" and "bash deploy.sh dev" first if the
# guide or test tweets changed.
set -euo pipefail

PROJECT=askmanifold-bot
REGION=us-central1
SERVICE_ACCOUNT=askmanifold-bot@askmanifold-bot.iam.gserviceaccount.com
IMAGE=${REGION}-docker.pkg.dev/${PROJECT}/builds/twitter-bot
ANTHROPIC_SECRET=projects/134303100058/secrets/ANTHROPIC_API_KEY:latest
JOB=askmanifold-batch

gcloud run jobs deploy ${JOB} --quiet \
  --image ${IMAGE} --project ${PROJECT} --region ${REGION} \
  --service-account ${SERVICE_ACCOUNT} \
  --set-secrets ANTHROPIC_API_KEY=${ANTHROPIC_SECRET} \
  --set-env-vars "^|^BATCH_TO_LOG=1|MANIFOLD_API_URL=https://api.manifold.markets|BATCH_ONLY=${1:-}" \
  --command node --args src/batch.js \
  --task-timeout 30m --max-retries 0 --memory 512Mi

echo "Running the test tweets (about 5 minutes)..."
EXECUTION=$(gcloud run jobs execute ${JOB} --project ${PROJECT} --region ${REGION} --wait --format='value(metadata.name)')

sleep 20 # logs take a moment to arrive
gcloud logging read \
  "resource.type=cloud_run_job AND resource.labels.job_name=${JOB} AND labels.\"run.googleapis.com/execution_name\"=${EXECUTION} AND jsonPayload.message=BATCH_RESULTS" \
  --project ${PROJECT} --limit 1 --format='value(jsonPayload.results)' > ~/test-results.md

if [ -s ~/test-results.md ]; then
  echo "Done. Download ~/test-results.md (⋮ menu > Download) and send it over."
else
  echo "No results found yet. Wait a minute and run this to fetch them again:"
  echo "gcloud logging read 'resource.type=cloud_run_job AND resource.labels.job_name=${JOB} AND jsonPayload.message=BATCH_RESULTS' --project ${PROJECT} --limit 1 --format='value(jsonPayload.results)' > ~/test-results.md"
fi
