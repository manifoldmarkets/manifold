#!/bin/bash
# Deletes every post on an X account. Run in Cloud Shell from the twitter-bot folder:
#   bash delete-tweets.sh bot     # @AskManifold
#   bash delete-tweets.sh other   # another account (e.g. @TestManifold), via a sign-in link
# Runs as a Cloud Run job with the bot's service account (the only one that can read the X keys),
# using the image from the last deploy. If Cloud Shell disconnects, the job keeps going.
set -euo pipefail

PROJECT=askmanifold-bot
REGION=us-central1
SERVICE_ACCOUNT=askmanifold-bot@askmanifold-bot.iam.gserviceaccount.com
IMAGE=${REGION}-docker.pkg.dev/${PROJECT}/builds/twitter-bot
JOB=askmanifold-delete

case "${1:-}" in bot|other) ;; *) echo "Usage: bash delete-tweets.sh bot   or   bash delete-tweets.sh other"; exit 1 ;; esac

echo "Setting up the job..."
gcloud run jobs deploy ${JOB} --quiet \
  --image ${IMAGE} --project ${PROJECT} --region ${REGION} \
  --service-account ${SERVICE_ACCOUNT} \
  --set-secrets X_API_KEY=X_API_KEY:latest,X_API_SECRET=X_API_SECRET:latest,X_ACCESS_TOKEN=X_ACCESS_TOKEN:latest,X_ACCESS_SECRET=X_ACCESS_SECRET:latest \
  --command node --args src/delete-tweets.js \
  --task-timeout 12h --max-retries 0 --memory 512Mi >/dev/null

# Prints one field of the newest log line with this message from an execution.
read_log() {
  gcloud logging read \
    "resource.type=cloud_run_job AND resource.labels.job_name=${JOB} AND labels.\"run.googleapis.com/execution_name\"=$1 AND jsonPayload.message=$2" \
    --project ${PROJECT} --limit 1 --format="value(jsonPayload.$3)"
}
run() { gcloud run jobs execute ${JOB} --project ${PROJECT} --region ${REGION} --update-env-vars "$1" --format='value(metadata.name)' --wait; }

if [ "$1" = bot ]; then
  VARS="DELETE_MODE=bot"
  read -r -p "Type AskManifold to delete every post on @AskManifold: " CONFIRM
else
  echo "Getting a sign-in link..."
  EXEC=$(run DELETE_MODE=link)
  sleep 20 # logs take a moment to arrive
  URL=$(read_log "$EXEC" DELETE_LINK url); TOKEN=$(read_log "$EXEC" DELETE_LINK token); TSECRET=$(read_log "$EXEC" DELETE_LINK secret)
  [ -n "$URL" ] || { echo "Couldn't get the link. Run this again in a minute."; exit 1; }
  echo
  echo "Open this in the browser signed into X as the account to empty, click Authorize, and come back with the number X shows:"
  echo "$URL"
  echo
  read -r -p "PIN: " PIN
  read -r -p "Type the name of the account to empty (e.g. TestManifold): " CONFIRM
  VARS="DELETE_MODE=pin,DELETE_TOKEN=${TOKEN},DELETE_TOKEN_SECRET=${TSECRET},DELETE_PIN=${PIN}"
fi

echo "Deleting. If X makes it pause this can take a while; if Cloud Shell disconnects, it keeps going."
EXEC=$(run "${VARS},DELETE_CONFIRM=${CONFIRM}") || true
sleep 20
SUMMARY=$(read_log "${EXEC:-none}" DELETE_DONE summary)
if [ -n "$SUMMARY" ]; then echo "$SUMMARY"
else
  echo "No result yet. To check later:"
  echo "gcloud logging read 'resource.type=cloud_run_job AND resource.labels.job_name=${JOB} AND jsonPayload.message=DELETE_DONE' --project ${PROJECT} --limit 1 --format='value(jsonPayload.summary)'"
fi
