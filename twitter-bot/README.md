# AskManifold — Twitter/X bot

Tag **@AskManifold** on X under a prediction and it drafts a Manifold market from that tweet. Nothing is created until the person who tagged it confirms.

1. Someone on the allowed list tags the bot, under their own prediction or under someone else's tweet (reply or quote tweet).
2. The bot replies with one of:
   - **a proposal:** question, how it read anything ambiguous, the exact close time, and (with `LONG_POSTS=true`, for a Premium account) the full market description;
   - **a question**, when the tweet is ambiguous (e.g. "by 2027": before Jan 1 or by Dec 31?);
   - **a decline**, when it's not a prediction (an opinion, a joke, already resolved).
3. The requester replies **"yes"** to create the market, **a change** to get a redraft, or **"no"** to drop it (a reply under "Scrapped it." brings it back). A decline can be challenged by replying with why.
4. On "yes", the market is created on the requester's paired Manifold account (`ACCOUNTS`), quoting the source tweet in full, and the bot replies with the link (with that account's referral code).

Only the person who started a conversation can answer it. Proposals nobody answers are forgotten after 7 days.

How the bot drafts markets (dates, sources, when to ask vs. decline, description format) is set in **`criteria-guide.md`**, which is plain English and read fresh on every draft. Edit that to change its behaviour; no code changes needed.

## Files
- `src/bot.js` — watches @AskManifold's mentions and runs the conversation
- `src/core.js` — drafting (Claude) and market creation (Manifold API)
- `src/try.js` — rehearse a conversation in the terminal, no X needed
- `src/batch.js` + `test-tweets.txt` — run every test tweet at once, results in `test-results.md`
- `test/flows.test.js` — rehearses every conversation path with fake X, Claude and Manifold (`npm test`)
- `criteria-guide.md` — the drafting rules
- `deploy.sh`, `setup-secrets.sh`, `Dockerfile` — deployment to Cloud Run

## Running locally
```
npm install
cp .env.example .env   # fill in the keys
npm run try -- "BTC will be under 50k by March"     # test drafting, no X
npm run batch                                         # run all test tweets
npm test                                              # rehearse every conversation path (no keys needed)
npm start                                             # run the bot on X
```
`npm run try` accepts `--author handle`, `--note "what the requester wrote"` and `--posted YYYY-MM-DD`.

## Deploying (Cloud Run, in its own Google Cloud project)
Runs in the `askmanifold-bot` project, separate from Manifold's main projects, as the service account `askmanifold-bot@askmanifold-bot.iam.gserviceaccount.com`. One always-on instance (`min-instances 1`, `max-instances 1`, no CPU throttling). It answers HTTP on `$PORT` only so Cloud Run sees it as healthy; that check says OK even when X is failing, so read the logs to see whether it's working. Dev and prod are two services in the same project (`askmanifold-dev`, `askmanifold-prod`).

Deploy from **Cloud Shell** (shell.cloud.google.com, signed in as moderation@manifold.markets); nothing to install.

**First time:** upload a copy of your `.env` (e.g. as `askmanifold-keys.env`) to Cloud Shell's home folder, then:
```
git clone -q --depth 1 --branch twitter-bot --filter=blob:none --sparse https://github.com/manifoldmarkets/manifold askmanifold && cd askmanifold && git sparse-checkout set twitter-bot && cd twitter-bot && bash setup-secrets.sh ~/askmanifold-keys.env && rm ~/askmanifold-keys.env && bash deploy.sh dev
```
`setup-secrets.sh` saves `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_SECRET` and `ACCOUNTS_DEV` (`{"<ALLOWED_USERNAME>": "<MANIFOLD_API_KEY>"}`) in Secret Manager without printing them. The Anthropic key is Manifold's shared `ANTHROPIC_API_KEY` secret in `dev-mantic-markets`. For the live site, create `ACCOUNTS_PROD` the same way with live-site API keys.

**Redeploy** after a change (finish open test conversations first; a redeploy forgets them):
```
cd ~/askmanifold && git pull -q && cd twitter-bot && bash deploy.sh dev     # or: bash deploy.sh prod
```
`STRANGER_REPLY="..." bash deploy.sh prod` sets a one-time reply to accounts that aren't on the list (default: say nothing). `criteria-guide.md` is built into the image, so a change to it needs a redeploy.

**Check it's running:** `gcloud run services logs read askmanifold-dev --region us-central1 --project askmanifold-bot --limit 15`

**Known limits of this first version:**
- Conversation state (open proposals, last mention seen) is kept in a file inside the container, so it's lost on restart or redeploy: open proposals are forgotten, and mentions that arrived while it was down are skipped. Fix: mount a Cloud Storage bucket and point `STATE_FILE` at it.
- During a redeploy two copies can overlap briefly, so a mention could occasionally get two replies.
- Up to 100 new mentions are read per check (every 90 seconds); beyond that, the oldest are skipped.
- Daily limits: 40 drafts and 10 markets (`MAX_DRAFTS_PER_DAY`, `MAX_MARKETS_PER_DAY`); reset on restart until state is kept in a bucket.
- The author's own follow-up tweets in a thread aren't read; the requester can quote them or paste the context.

## Ideas for later
- Duplicate-market search before proposing (link the existing market instead).
- Reverse Cramer: watch one account and queue drafts for approval.
- Verified X↔Manifold account linking, so many people can use it without sharing API keys.
- Multiple-choice and numeric markets.
- A once-per-person reply to strangers who answer someone else's proposal.
