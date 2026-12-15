# Onboarding v3

## Today

Recorded on dev with a fresh test user. Welcome → name → animated rain
forecast → topic chips → Home. The origami birds move the probability but
never show a payout. Dev displays chips even for production-specific IDs.
Choosing none still populated Home. This branch starts with #4364 on #4437. It keeps the
site-wide welcome (except Twitch), inline buy panel and pending-bet handoff.

## First visit

Keep your name or change it. A small referral line shows the cached invitation.
Choosing Nobody clears attribution. Explicit referrals settle with the name and
become read-only. Untouched creator links still wait for onboarding and a visit
to /, /home, /browse or /feed. Skip the guide at any time.

- Guide A (default or `?guide=a`) uses a practice forecast and a payoff example
  before three live questions. On market links and pending orders return to
  the original prediction instead.
- Guide B (`?guide=b`) has one short explanation, then tips by the balance,
  quests and buy panel as they appear. Record each impression and Skip tips
  privately on the account. These are manual previews.
- No topic selection. Home defaults to All by score until browse history is
  sufficient. Feed already falls back to trending public markets. The first
  trade suggests follows from that question.

## Reasons to return

Give the loan chest and quests their own private Getting Started checklist
alongside the picture guides. Opening either earns no mana. Preserve the
two-day loan wait and the existing prize ladder.

Rotate one shared topic at Pacific midnight. Freeze the first eligible selection
in Postgres per day so changing listings and multiple API instances agree.
Count direct public mana market tags with traders. Skip missing or thin groups
(fewer than ten) and hide the quest if all fail, as on dev at review time.
Use the server's executed buys, never submitted orders. Perp submissions
can expire unfilled. Keep them out unless a settled trade hook is available.
Pay a flat M10 once for a qualifying M10 purchase, subject to bonus eligibility.

## Rollout and questions for Tod

Use independent common flags for the guide, learning checklist and daily quest.
Keep production off for review. Measure first trade within 60 minutes and
repeat trades on days 2–7 by signup cohort. Manual guide comparisons are
descriptive only. Should creator attribution change? Should this reward scale
with membership? Should dev seed ten eligible markets for a full walkthrough?
