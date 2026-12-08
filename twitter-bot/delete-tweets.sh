#!/bin/bash
# Deletes every post on an X account. Run in Cloud Shell from the twitter-bot folder:
#   bash delete-tweets.sh bot     # @AskManifold
#   bash delete-tweets.sh other   # another account (e.g. @TestManifold), via a sign-in link
set -e
cd "$(dirname "$0")"
PROJECT=askmanifold-bot
secret() { gcloud secrets versions access latest --secret="$1" --project "$PROJECT"; }
[ -d node_modules ] || npm ci --omit=dev --silent
export X_API_KEY="$(secret X_API_KEY)" X_API_SECRET="$(secret X_API_SECRET)"
if [ "$1" = bot ]; then
  export X_ACCESS_TOKEN="$(secret X_ACCESS_TOKEN)" X_ACCESS_SECRET="$(secret X_ACCESS_SECRET)"
fi
node src/delete-tweets.js "$1"
