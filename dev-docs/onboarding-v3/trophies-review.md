# Trophy system review

Reviewed #4437 as merged in onboarding-v3, including the published dev
integration with #4486. References use paths on this branch unless noted.
No prize, eligibility, launch or membership changes in this review.

## Findings in priority order

1. **P2 · A valid trade can be permanently invisible.** In
   `backend/shared/src/starter-trophy-stats.ts:24–28,48–76`, the first
   3,000 raw rows and 500 non-redemption rows are selected before the API
   and currency filters. An account with 500 API orders followed by its
   first M10 site buy still has zero starter trades. A later buy cannot
   fix it. The same applies to first sales and limit fills. The cap has a
   real performance purpose. Preserve bounded reads, report saturation and
   consider incremental counts for unfinished milestones. Sent to Claude
   for #4385 (G11, accepted C13). Claude sampled 400 active traders on
   production (C15). 262 had a saturated window, all with at least 25
   eligible site trades. No missed first buy in that sample. Track this
   limit on #4385 and keep the bounded read for launch.
2. **P2 · The new guide directory could send people to the wrong place.**
   `web/components/trophies/getting-started-guides.tsx:69–91` originally
   rendered raw links. Topics would lead to Browse, desktop notifications
   to settings and First Sale to a Trades tab that may not exist. The card
   already handles these cases in `trophy-cta-button.tsx:33–108`.
   Fixed on this branch in 2ea4f0653 by using that same component and
   retaining eligibility notes. Quest links now scroll to the directory.
   In 390px Chrome, the old link landed with only the heading above the
   bottom navigation. Opening quests showed 1/2 explored. First Trades
   expanded to real pictures and the M10 instruction.
3. **P3 · A paid grant can miss its expiry notice.** In
   `backend/shared/src/trophy-prizes.ts:504–514,599–610`, an exception
   writing the notice is logged after the grant is recorded. The sweep
   in `backend/scheduler/src/jobs/settle-trophy-prizes.ts:15–26` retries
   pending parts. With no part left there is no notice retry through that
   path. Claude pointed out the daily backstop (G11, C16).
   `backend/scheduler/src/jobs/check-subscription-expiry.ts:19–28`
   includes active grants ending within three days. A short grant
   that expires before the next run can miss both. No evidence of
   a lost payment. Treat as a known limit on #4486.
4. **P3 · The last step can imply an immediate unlock.** In
   `web/components/trophies/trophy-how-tos.ts:105–123` Limit finishes
   with placing the order. `backend/shared/src/starter-trophy-stats.ts:69–75,93–96`
   requires an actual positive fill and excludes silent orders. Keep the
   explanation from `common/src/trophies.ts:320–324` visible alongside
   the pictures (now done in the guide directory). First Trades also
   aggregates buys by market and Pacific day, unlike the new single-buy
   daily topic rule. Explain that distinction when both appear together.
5. **P3 · Mobile readers cannot pause the slideshow.**
   `web/components/trophies/how-to-slideshow.tsx:12–45,95–109` advances
   every 2.5s, even after a manual choice. Reduced motion disables this.
   An inactive 8px dot plus 6px padding each side yields a 20px target.
   Recommend stopping autoplay on interaction and expanding invisible
   padding. The step list in `trophy-how-to.tsx:92–118` is a useful fallback.
6. **P3 · Redundant trophy reads during navigation.**
   `web/components/trophies/trophy-nudge-provider.tsx:80–97` schedules
   an extra read after any route change while views are incomplete, even
   between pages that cannot count. Separate timers also follow bets.
   `backend/api/src/get-user-trophies.ts:30–51` originally ran both starter
   queries even for visitors. Dev already limits full stats to the owner
   and defers toasts until a modal closes. Keep those upstream fixes.
   Measure reads per active account before changing refresh timing.
7. **Watch the existing low-effort rewards.**
   `common/src/trophy-prizes.ts:80–110` and
   `backend/shared/src/starter-trophy-stats.ts:130–138,157–162,186–195`
   permit M95 total for 50 distinct opens and M25 for following three
   topics. There is no dwell or sustained-follow requirement. The view
   incentive is explicitly intentional. The first qualifying friend can
   add three Plus days on top of the separate referral payment before a
   first trade. Monitor repeated low-activity referrals. Keep the two new
   learning actions at M0 and outside the prize and pin counts.

## Controls checked

- Definitions and tiers in `common/src/trophies.ts:256–747,895–960`
  separate starter progress, ranked lifetime achievements, prelaunch
  anniversaries and net worth. `common/src/trophy-prizes.ts:45–113` gives
  leagues and age separate treatment and excludes legacy charity.
  `backend/shared/src/backfill-starter-trophies.ts:28–96` records the
  processed marker in the same transaction as historical rows.
- Live achievements in `backend/api/src/get-user-achievements.ts:230–329`
  use trade, profit, referral, league and creation sources. Nightly ranks
  use a locked snapshot and atomic replacement in
  `backend/scheduler/src/jobs/update-trophy-ranks.ts:134–156,178–258`.
  The membership branch counts paid periods. Owner-only receipts stay
  separate from the public showcase. Check public months disclosure at
  the Member claim on #4486.
- `backend/api/src/claim-trophy.ts:61–92,126–235` validates ownership,
  launch readiness and milestones, rechecks deletion and bans under
  lock and handles already claimed tiers. Receipt insertion in
  `backend/shared/src/trophy-prizes.ts:170–240` rejects repeated IDs,
  validates amounts and deduplicates concurrent payments. Grant retries
  reuse their source IDs and recheck standing (lines 544–595). Admin
  unclaim keeps receipts (`backend/api/src/unclaim-trophy.ts:7–43`).
- `web/hooks/use-user-trophies.ts:18–80` separates viewers.
  `web/hooks/user-trophies-store.ts:145–180` reconciles in-flight reads.
  `web/components/trophies/trophies-tab.tsx:106–126,270–288` separates
  own claims from visitor cards. `trophy-card.tsx:210–238,425–445`
  distinguishes collection from claiming, `trophy-claim-modal.tsx:93–117`
  handles pending prize parts, and `profile-showcase.tsx:82–120` checks
  earned slots. No duplicate-payout path was found in this review.

No new payouts proposed. Direct incremental reward cost of these UI
changes is M0/month with zero additional membership days or freezes.
The cost of correcting the capped sample depends on affected unpaid
milestones. The active-trader sample did not establish a cost for this edge case.
