# Onboarding v3

## Today

Recorded on dev with a fresh test user. Welcome → name → animated rain
forecast → topic chips → Home. The origami birds move the probability but
never show a payout. Dev displays chips even for production-specific IDs.
Choosing none still populated Home. This branch starts with #4364 on #4437.
It keeps the site-wide welcome (except Twitch), inline buy panel and
pending-bet handoff.

## First visit

Keep your name or change it. A small referral line shows the cached invitation.
Choosing Nobody clears attribution. Explicit referrals settle with the name and
become read-only. Untouched creator links still wait for onboarding and a visit
to /, /home, /browse or /feed. Skip the guide at any time.

- Guide A (default or `?guide=a`) lets you trade a rain forecast with
  practice mana. Switch tomorrow's weather to compare the payout and the
  profit, then try one of three live questions. A market link or pending
  order returns you to the original prediction.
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
Count each executed, non-API buy separately, including a newly filled limit
order. Combine split answers on a single purchase. Perp submissions
can expire unfilled. Keep them out unless a settled trade hook is available.
Pay a flat M10 once for a qualifying M10 purchase, subject to bonus eligibility.

## Rollout and questions for Tod

In `common/src/onboarding.ts`, `WELCOME_V3_ENABLED` and `LEARN_STEPS_ENABLED`
default on for dev only. Turning off the guide restores #4364. Compare fresh
accounts via `/admin/test-user?guide=a` and `?guide=b`. Open the streak on
Home to reach the guides on your Trophies tab.

`DAILY_TOPIC_QUEST_ENABLED` in `common/src/quest.ts` defaults off everywhere.
After applying `2026121601_daily_topic_quest.sql` in a local database, set
`NEXT_PUBLIC_DAILY_TOPIC_QUEST=true` in both API and web builds.

Measure the share of all signups making a first prediction within 60 minutes
and the share trading again on days 2–7. Use actual fills and group by signup
cohort. Manual guide comparisons are descriptive only.

Should creator attribution change? Should this reward scale with membership?
Should dev seed ten eligible markets for a full walkthrough?
