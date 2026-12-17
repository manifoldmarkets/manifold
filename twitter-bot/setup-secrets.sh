#!/bin/bash
# Copies the bot's keys from a .env file into Secret Manager in the askmanifold-bot project.
# Run it in Cloud Shell (signed in as moderation@manifold.markets) after uploading your .env:
#   ./setup-secrets.sh ~/.env
# Safe to run again: it adds a new version of each secret instead of failing. Prints no keys.
#
# Creates: X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET, and ACCOUNTS_DEV, which pairs
# ALLOWED_USERNAME with MANIFOLD_API_KEY from the .env: {"TestManifold": "<dev Manifold key>"}.
# The Anthropic key is not copied; the server uses Manifold's shared one.
set -euo pipefail

ENV_FILE=${1:?usage: ./setup-secrets.sh path/to/.env}
PROJECT=askmanifold-bot

# Read KEY=value lines without running the file as a script.
get() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"; }

put() { # put NAME VALUE
  if [ -z "$2" ]; then echo "  $1: missing from $ENV_FILE, skipped"; return; fi
  if gcloud secrets describe "$1" --project "$PROJECT" >/dev/null 2>&1; then
    printf %s "$2" | gcloud secrets versions add "$1" --project "$PROJECT" --data-file=- >/dev/null
    echo "  $1: updated"
  else
    printf %s "$2" | gcloud secrets create "$1" --project "$PROJECT" --replication-policy=automatic --data-file=- >/dev/null
    echo "  $1: created"
  fi
}

echo "Saving secrets in $PROJECT:"
for k in X_API_KEY X_API_SECRET X_ACCESS_TOKEN X_ACCESS_SECRET; do put "$k" "$(get "$k")"; done

USER_HANDLE=$(get ALLOWED_USERNAME)
DEV_KEY=$(get MANIFOLD_API_KEY)
if [ -n "$USER_HANDLE" ] && [ -n "$DEV_KEY" ]; then
  put ACCOUNTS_DEV "{\"$USER_HANDLE\": \"$DEV_KEY\"}"
else
  echo "  ACCOUNTS_DEV: needs ALLOWED_USERNAME and MANIFOLD_API_KEY in $ENV_FILE, skipped"
fi
echo "Done. Delete the uploaded .env from Cloud Shell when you're finished: rm $ENV_FILE"
