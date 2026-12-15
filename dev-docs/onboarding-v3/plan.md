# Onboarding v3 review plan

A fresh dev signup showed welcome, name, an animated rain forecast and topic
chips. Skipping every topic still gave a populated Home. The first pass
(`91f98eb98`) builds on #4364 and #4437. Keep the original recordings
and each new comparison outside git.

## Next pass

- A keeps one practice market in place. Show price history and a new quote
  when buying Yes or No. Let people compare outcomes and take the same
  action on three real questions. Never submit a trade from the simulation.
- B gives one explanation and points at real controls as they appear.
  Skip guide on the name screen goes straight to those tips. Skip tips ends
  them. Store progress privately and count the crossover separately.
- Compare fresh accounts via `/admin/test-user?guide=a` and `?guide=b`.
  Leave assignment manual. Keep implicit creator attribution and the signed-out
  handoff. Each of welcome, learn steps and daily topic has its own flag.
- Measure non-API purchases in the first hour and repeat purchases 24–168
  hours after signup in fully observed cohorts. Rank and test further changes.
  Review the full trophy system and send upstream issues to its owner.

## Dev QA

Coordinate the shared dev branch with Claude. Verify both phone themes,
keyboard and WebView, referral settlement, signed-out resumption, first buy,
tip dismissal across devices, and both private learn actions. Topic is off
pending its schema and ten active markets in one group. Check shared daily
selection, M9 versus M10, sells, repeated fills and Pacific rollover there.
Test with local Postgres fixtures until ready. No production changes.

## For Tod

- Keep existing creator attribution and manual previews for now. No additional
  scheduled spend. If randomized later, analyse by original assignment.
- Keep today's topic at a flat M10 with no membership uplift. At 680 daily
  traders and 30 days, full participation would cost M204,000/month. Defer
  enabling until dev QA. Leave perps out until fills have a suitable hook.
- Learn steps, visual guidance and discovery changes add M0 in direct
  incentives. Keep prize amounts, eligibility and launch backfill unchanged.
