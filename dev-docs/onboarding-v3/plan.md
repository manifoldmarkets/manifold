# Onboarding v3 rollout plan

Original dev signup went through welcome, name, a rain animation and topic
chips. No picks still produced a populated Home. Keep the entry coverage
and signed-out order handoff from #4364. Ask only for a name and optional
invitation. Explicit invitations settle after name save and become read-only.
An untouched inferred creator waits until onboarding is over on /, /home,
/browse or /feed. An explicit Nobody clears the pending choice.

## Browser comparison

Both guides start with welcome 03. The counters use public Manifold totals.
While the screen is visible, it asks for an update seven seconds after each
response. Markets update on receipt. Trades start up to six confirmed trades
behind and tick up by one or two at a time. Reduced motion shows the latest
value directly. The form works if the totals are unavailable.

- [A](https://dev.manifold.markets/browse?replay=1&guide=a) is the default.
  Make a Ṁ10 practice prediction in v12, see the chart move and compare
  the two possible results. Then preview up to three live markets.
  Market links, pending orders and the signed-out experiment keep their handoff.
- [B](https://dev.manifold.markets/browse?replay=1&guide=b) offers the same
  practice market, then points at the site's controls. Skip guide on page one
  opens B's tips in either guide. Skip tips ends them. Real signups claim
  each tip privately once per account. Tips stop after the first week.
- Replay works on Browse signed in or out. Signed-in users can also replay
  from Home. Welcome writes are skipped. Confirmed trades use dev balances.
  For fresh accounts use `/admin/test-user?guide=a` or `?guide=b` with
  the existing setup. No random assignment. Measure crossover by original guide.
- This branch keeps only welcome 03. On the local DEV build open
  `/browse?replay=tips&guide=b` to start at the highlighted market. Open
  its question for the current percentage and Yes/No tips, or choose Next
  for the shortcut in the list. Pick either side to see the same amount
  slider tip once across both paths. The same query starts the tour on
  a market URL. Reload to start over.
- The chart header labels linked answers (chances total 100%) and
  independent answers (set markets with no fixed total). Hover, focus or
  tap a badge to read its explanation. The checked grid matches market
  creation. Browse uses the same two icons and keeps the whole row clickable.
  Labels stay visible after dismissal and with the chart hidden. The first
  tradable mana market of each kind with three or more answers gets its
  own explanation. Two-answer matchups show help only on request.
- The web route `/api/welcome/activity` is dev-only. It uses anonymous
  aggregate reads. Production needs a backend rollup and a shared cache
  sized for signup traffic before the counters can ship there.

- Video archive outside git in `C:\Projects\onboarding-v3-screens`.
  Original signup and `v1` through `v4` each retained. Each version has
  `guide-a.mp4` and `guide-b.mp4`. V1 (91f98eb98) and V2 (18e285e16)
  used simulated site controls. V3 (a825828ed) and V4 (660319bf0 through 734737a7a) use
  the deployed dev site. V4 improves question selection, focus and pointers.
  In `v4`, `guide-a-desktop.mp4` shows a Yes practice run.
  `guide-b-desktop.mp4` starts at the first-page skip in A. The phone
  recordings show a No practice run and B's own introduction.

## Independent flags

All are enabled only in DEV. The first four live in `common/src/onboarding.ts`.

| Flag                      | Scope                                                                |
| ------------------------- | -------------------------------------------------------------------- |
| WELCOME_V3_ENABLED        | Two guides, private tips and quiet attribution. Off restores #4364.  |
| LEARN_STEPS_ENABLED       | Private loan and quests checklist, directory and contextual actions. |
| SECOND_QUESTION_ENABLED   | One related Home question during the first 24h after one market.     |
| FIRST_WEEK_RECAP_ENABLED  | Home update on an early public purchase at ages 24–168h.             |
| DAILY_TOPIC_QUEST_ENABLED | Daily topic selection, UI and scoring in `common/src/quest.ts`.      |

Read [retention](retention.md) for the 2,827-account cohort and
[trophy review](trophies-review.md) for upstream findings. The Home cards
are optional, dismissible and carry no new reward.

## Dev QA

The additive migration and four missing Science tags were applied to dev.
Ten existing markets qualified at inspection. No seeded trades.
Check counts again after expiries. The first lookup pins even an empty
day, with one selection shared across all instances until Pacific midnight.
The signed-in profile used for replay is bonus-restricted. Its quest list
correctly omitted this card. The quests learn step appeared as 1/2 explored
and the picture guide opened. Confirmed first-screen skip, preview controls,
Got it retaining the open order form, and return to quests on mobile Chrome.
Checked 1280×800 desktop, 390×760 phone and dark 320×568 on the dev site.
The payout tip fits at 320px. The balance pointer follows the active nav
in both directions when resizing. Restored automatic theme after QA.
Welcome 03 and v12 are live through 0f8bd49ee, merged into trophies-dev at 21dfcc8db.
Verified both Browse replays signed in and out, including the first order
preview and the tips. Checked the trade counter through a thousands rollover
and tested market changes, quiet periods and reduced motion in a component test.
The shared dev API is on 51cb38dd7.

The expanded tips and selector removal are pending review on onboarding-v3.
Deploy the API before the web after approval so the new private tip events
pass validation. No migration is required for the tips. Checked the new
paths in local DEV replay on desktop and at 320×568, including a changed
amount, both kinds of multiple choice, and no repeat after navigating.

Remaining checks before wider release:

1. On fresh accounts verify genuine name and referral writes including
   Nobody, locked referrals, market deep links and pending order resumption.
   Confirm tips never replay after reload, another device or Skip tips.
2. Test store WebView, keyboard and dark mode on physical phones. Check a
   loan-eligible account older than two days for the second private step.
3. On two eligible dev accounts compare the topic and link. Test M9 vs M10,
   a sell, blocked account, passive maker fill, split purchase, simultaneous
   retries, and rollover. Confirm exactly one M10 credit per person per day.
   Local database tests cover the rules and race handling.
4. Check the related question after a first buy and its removal after a
   second distinct market. On a returning account verify a price change
   or resolution and the day-seven cutoff. The recordings stop before buying.

## For Tod

- Keep A as manual default until ready for an account-level A/B test.
  Preserve crossover, count by assignment and record skips separately.
  Use first-hour activation and 24–168h repeat buys per signup. M0/month
  in new incentives for the guides, Home cards and learn steps.
- Keep the creator attribution rule pending a separate decision. M0 change
  in rates. Each extra successful referral carries the existing M1,000
  base amount before account adjustments, so monitor payout volume.
- Keep the topic at M10 once daily without a membership uplift. At 680
  daily traders for 30 days, 25% participation costs M51,000/month and
  100% costs M204,000/month. Leave production off pending eligible QA.
  Keep perps out. A submitted order may expire and settlement lacks a
  clean post-commit hook. M0 added for perps.
- Keep trophy prizes, thresholds and launch rules unchanged. M0 rate change.
  Keep the read window on #4385 and monitor saturation. Claude found no
  blocked initial purchases in a sample of 400 active traders (C15).
