# Trophies

The 14 main trophies have 126 milestones. The ten-step Spectrum runs from green through teal, blue, indigo, purple, pink, crimson, orange and gold to prismatic. Net Worth has nine steps and skips teal. Legacy Charity keeps six colours (green, blue, purple, crimson, gold and prismatic). Close Call has one step. The 14 Getting Started trophies have 29 additional milestones, including two unpaid lessons.

`common/src/trophies.ts` defines thresholds, titles, claim eligibility and pin rules. Claiming records the selected milestone and all lower ones in `user_trophy_milestones`. The records last. Each milestone pays its prize once (see [Prizes](#prizes)). Retired IDs are ignored. Keep IDs stable after launch. Milestone IDs use lower-case letters, digits and hyphens only.

**Net Worth** shows the highest tier covered by the latest portfolio snapshot, starting at M2,500 for Minnow and ending at M500,000 for Whale. It adds mana balance and investment value from the same snapshot and rounds down to whole mana. Investment value already accounts for position loans. The live stat uses the latest available snapshot at any age and is zero before the first one. Mana other accounts sent this one (managrams, manalinks, bounty awards and cancelled bounties) is left out for 7 days and an hour, counted back from the snapshot, so lent mana doesn't count (Tod, 17 Dec). The extra hour covers the time between reading balances and stamping the snapshot. A gift counts once a snapshot taken 7 days and an hour after it exists. A snapshot stamped in the future counts back from now. What the account sent on is never added back: a snapshot can be a day old or more, and a later send would cancel a receipt the snapshot still holds. The nightly peaks and ranks, which pay nothing, leave out all of these except bounty awards, counting 7 days back from now. A claim checks the snapshot value inside its transaction and needs a snapshot at most 72 hours old. An account that hasn't traded in 6 weeks usually has no fresh snapshot (1,429 accounts at Minnow or above on 17 Dec), so it can claim soon after its next trade. A fresh snapshot (at most 72 hours old) can also raise the stored peak, both at claim time and in the nightly job.

A drop lowers the displayed Net Worth tier. A higher previous tier appears as history. Below Minnow, a pinned badge shows the best tier in grey with a **Best** label. Claims still count towards the showcase slots. Other claimed milestone badges last, including Prediction Streak, which measures the longest-ever streak.

**Account Age** uses UTC calendar anniversaries at signup, 1, 3, 6, 12 and 18 months, then 2, 3, 4 and 5 years. The live stat expresses completed months plus the elapsed fraction of the current month in years. A January 31 signup reaches one month on the last day of February at its signup time.

**Close Call** has one milestone: a streak freeze saved your streak. The nightly `reset-betting-streaks` job adds one to `users.data.streakFreezesUsed` in the same update that uses the freeze, so saves from before that job's deploy don't count. The trophy has no nightly title.

**Charity Giveaways** adds up the mana an account has spent on charity giveaway entries (`charity_giveaway_tickets.mana_spent`), from Entry Holder (M100) to Saint (M100,000). Entries are paid from the balance and never refunded, so the total only rises. Entry Holder pays its M100 back, with green's freeze; the other steps pay by colour. It is ranked; **Legacy Charity**, which counts the old program's donations and can't grow, is not. Use sweepstakes wording for it: "entries".

**Best Season** is the most mana an account earned in one league season (`leagues.mana_earned`), counting finished seasons only (`leagues_season_end_times.status = 'complete'`; Tod, 1 Dec): a running season's earnings move both ways until it ends. Payday (M250) to All-Time Great (M250,000). It is ranked, and pays membership days only (Tod, 1 Dec), since leagues already pay mana prizes: a day of Plus for each of the first two steps, rising to 14 days of Pro at the top.

**Profitable Markets** runs from Lucky (10), Steady (25), Savvy (50), Shrewd (100), Tactician (250), Sage (400), Seer (500) and Sharpe (750) to Clairvoyant (1,000) and Oracle (2,000). Talent Scout requires 25 qualifying referrals.

Owners can browse all milestones. Visitors see claimed trophies, current Net Worth and nightly titles. Showcase pins are stored in `user_showcase`. Slots open at 0, 10 and 25 claimed milestones. A pin can show a claimed trophy or the current league badge. A held title shows on that trophy's pin and on its card in the trophies tab. The profile has no separate row of titles (Tod, 17 Dec), so a title on a trophy that isn't pinned or claimed shows only in the trophies tab.

## Nightly titles

The main scheduler runs `update-trophy-ranks` at 4:10 AM Los Angeles time after the achievement refreshes. Any score that has reached the trophy's first milestone can rank (Tod, 29 Nov). The title takes the name of the milestone the score has reached, so the 20th holder at Guardian Angel is a Super Guardian Angel and the top five Saints are Mega Saints. The Super, Mega and #1 pin art is drawn from the top milestone and shows only for a score at that milestone; other holders keep their milestone's art inside the rank ring. For Net Worth, a recent `lastBetTime` proves activity without a lookup. Nobody below the 25th such eligible score can make the top 25, so only accounts at or above it get the bet and order lookups.

| Trophy             | Ranked value                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Net Worth          | Latest qualifying portfolio snapshot for an active trader                                                                    |
| Prediction Streak  | Longest of the paid bonus streak, longest ended streak and current streak, from the 3:40 AM transactions view                |
| Profitable Markets | Resolved, undeleted, non-cancelled mana markets where the user's finite summary profit exceeds M0.00000001                   |
| Markets Created    | Public, undeleted mana markets you created with at least 10 traders, excluding polls and bounties                            |
| Creator Popularity | All-time creator traders, counted once per market                                                                            |
| Liked Comments     | Distinct visible comments on public markets or public legacy posts by the holder that another eligible person liked          |
| Leagues            | Silver, Gold, Platinum and Diamond score 1–4. Each Masters season adds one to 4. GOAT requires 8 Masters seasons (level 12). |
| Charity Giveaways  | All-time mana spent on charity giveaway entries                                                                              |
| Best Season        | Most mana earned in one finished league season, in whole mana                                                                |

For Net Worth, an active trader has placed a trade or order in the last 90 days, or has an open order that can still fill. The 90-day window runs from placement and includes perpetuals orders and maker orders that have since filled. To qualify through an older open order, the holder needs at least M1 in spendable mana and trading must be enabled for the market's token. The order must have remaining quantity, be uncancelled and unexpired, and be on a market that is still trading with an unresolved answer if it specifies one.

Ranked accounts must be people. Bots, deleted accounts, accounts in `BANNED_TRADING_USER_IDS` and users with active bans other than mod alerts are ineligible. The migration seeds `trophy_rank_exclusions` with the production IDs of `@Manifund`, `@Manifold`, `@ManifoldSports`, `@ManifoldPolitics`, `@MNX` and `@predyx_markets`. The same person rules apply to likers and qualifying referrals independently of that exclusions table.

Markets Created uses `contracts.unique_bettor_count`, which includes bot traders. The streak rank reflects the last successful `mv_ach_txns_achievements` refresh.

Equal scores share a rank and the next one is skipped (1, 2, 2, 4), so there can be more than one #1, five Megas or 25 Supers (Tod, 29 Nov). First place holds #1, ranks 2–5 hold Mega and ranks 6–25 hold Super. The prefix goes before the name of the milestone the score has reached, such as Mega Whale or Super Guardian Angel. A pinned trophy shows its title and that milestone's art, except a Net Worth pin whose live tier has moved since the nightly run: it shows the live tier inside the title's ring. Titles last only while the rank is held. They require no claim and pay no prize.

| New table                | Contents                                                                    |
| ------------------------ | --------------------------------------------------------------------------- |
| `trophy_rank_exclusions` | Private holder exclusions and their reasons                                 |
| `user_net_worth_peaks`   | Private positive high recorded by a claim or nightly run, and its timestamp |
| `trophy_ranks`           | Public current holders, values, ranks and a single publication timestamp    |
| `trophy_rank_state`      | Public timestamp of the latest publication, including a run with no holders |

A session advisory lock serializes nightly publishers. Each run samples net worth and computes all ranks in one read-only, repeatable-read transaction. A read-committed transaction publishes Net Worth highs, current ranks and publication time together. A higher peak recorded by a concurrent claim wins. `get-user-trophies` reads current ranks, the Net Worth peak, claims, starter progress and pins in one snapshot.

To exclude another holder, insert their user ID and a reason. Dev needs its own rows for any desired exclusions.

```sql
insert into
  trophy_rank_exclusions (user_id, reason)
values
  ('<user ID>', '<reason>');
```

## Known limitations

- A portfolio snapshot older than 72 hours drops out of Net Worth ranks. In the production review, 2 of 63 accounts at M500,000 or more had stale snapshots. Neither had traded in the preceding 90 days.
- The Net Worth peak shown includes today's fresh snapshot. It becomes permanent when you claim a Net Worth milestone or the nightly run records it. A dip before then can lower the displayed peak.
- The portfolio writer read positions before it read cash, so a sale between those reads could count both the position and its proceeds. #4411 reads both in one snapshot and must be deployed, with a full pass, before this PR's API (Deploy step 7).
- The writer updates its in-memory portfolio before the history insert succeeds. If the insert fails and the portfolio stays the same on the next run, the writer can advance `last_calculated` on the old row. Stale values can then pass the 72-hour freshness check for claims, peak recording and ranks. Prod logged no failed inserts from 3 Dec to 17 Dec. Follow-up: drop the cached portfolio when the insert fails.
- Two legacy multiple-choice markets in production have `isResolved` set in their data and a null contract `resolution`. Profitable Markets skips both, so profitable holders receive no credit for either market.
- The nav count and unlock toasts cover milestones that are reached and unclaimed. A milestone claimed before prizes existed has a prize to collect, and only its trophy card says so.
- Trophy days bypass the 30-day holding cap. Higher days run as a free upgrade while paid time continues. Same-tier and lower-tier days extend the paid row at the ratio of monthly tier prices. With no paid plan, free days run highest tier first and then oldest. The `MEMBERSHIP_GRANTS` switch pauses both starts and extensions. See [Free membership days](../membership-grants.md).
- Trophy grants settle quietly (`quietStart`). Once a user's parts settle, `writeCurrentExpiryNotice` can announce both the upgrade and the total extension. The grants sweep checks for missing delivery receipts independently of the trophy retry queue. The sweep only recovers applications older than ten minutes. Upgrades use the start notice for their expiry warning, even after paid access lapses. Other short free grants check the three-day window and skip warnings for same-tier handoffs.
- A flagged or bonus-blocked account's prizes stay unrecorded and pay in full once its standing clears. Membership days already pending when an account is flagged or bonus-blocked wait too, and are granted once it clears.
- Net Worth on the trophy page uses the latest portfolio snapshot, which is usually under a day old (a few accounts outside both jobs keep older ones): the minute job reaches about 1,350 accounts an hour, oldest first, and the daily full pass refreshes most accounts around 13:40 UTC. It can trail the profile, and a tier reached by trading shows once the account's turn comes.
- For about 7 days after receiving mana from another account, the trophy's Net Worth reads lower than the profile's, even if the mana was passed on. This includes a creator's own refund from a cancelled bounty.
- The page still offers a Net Worth claim on a snapshot over 72 hours old; the claim then explains that the account needs a trade first. Follow-up: return freshness and disable the button.
- Unlock toasts for ladders other than Getting Started show at the first page change or focus at least 5 minutes after the last read, so they can come a while after the trade that reached them. Navigation reads those stats at most every 5 minutes, never right after a bet and never in a hidden tab, because they take seconds for the biggest accounts (Tod, 17 Dec). After a failed read, navigation waits 30 seconds before reading again, doubling up to 10 minutes. Getting Started stats are still read 30 seconds after a bet. `claim-trophy` reuses an account's stats from the last minute when they already reach the milestone asked for, and otherwise reads them again.
- Net Worth is claimed against the current snapshot, also when collecting: a flagged account that claimed a tier and has since dropped below it collects that prize once it's back at the tier.
- During a web deploy, a tab still running the older bundle doesn't know a newly added trophy (Markets Viewed, Best Season). Saving pins there drops such a pin made in a newer tab. Accepted: rare, and the pin can be added again.

## Onboarding

Every account can earn Getting Started trophies after launch. For older accounts, the [launch backfill](#getting-started-launch) records a zero-prize receipt for each step already reached and claims the public ones. Later steps pay their usual prizes. Two rules keep Member and Bring a Friend open to older accounts (Tod, 14 Dec).

- **Member** stays claimable even if the payment was before launch. The backfill skips it. A lapsed member can claim the badge and collect seven days of their paid tier after paying again.
- **Bring a Friend** counts only people who sign up at or after launch. The backfill skips this step so the referrer can collect even if their friend joins during a live run. The lifetime Referrals trophy still counts qualifying referrals from any date.

The profile uses `getStarterStatsWithTracking`. Claims use the same stats through `getStarterStats`.

New accounts start with M1,000 until the Getting Started launch and M500 from that instant. Signup uses the transaction start time, matching the account creation timestamp used for backfill eligibility.

| Trophy           | Milestones                                                                  | Stat                                                                                                         |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| First Trades     | First Trade 1, Hat Trick 3, High Five 5, Getting Going 10, In the Groove 25 | Market-days whose buys add up to M10 or more                                                                 |
| Markets Explored | Curious 3, Explorer 10, Globetrotter 25, Cartographer 50                    | Distinct markets among those market-days                                                                     |
| Markets Viewed   | Look Around 3, Window Shopper 10, Sightseer 25, Well Read 50                | Markets whose page the account has opened (`user_contract_views.last_page_view_ts`), including before signup |
| Days Active      | Back Again 2, Three Days 3, Five Days 5, Full Week 7, Ten Days 10           | Distinct Pacific days among them                                                                             |
| Wins             | Called It 1, Hot Hand 3                                                     | Resolved mana markets with a profit: the Profitable Markets rule, less markets the account created           |
| Topics           | Pick Your Topics 3                                                          | Topics followed                                                                                              |
| First Sale       | First Sale 1                                                                | Market-days whose sells add up to M10 or more                                                                |
| Limit Order      | Limit Order 1                                                               | Limit orders that have filled, any amount; unfilled orders count for nothing. Silent orders don't count      |
| Stay in the Loop | Stay in the Loop 1                                                          | A push token in Expo's format on the account, or the old push notification bonus                             |
| First Question   | First Question 1                                                            | Public mana markets the account created with at least 5 traders, excluding polls and bounties                |
| Bring a Friend   | Bring a Friend 1                                                            | People who signed up with the referral at or after launch. The usual person rules apply                      |
| Member           | Member 1                                                                    | Months paid for on either rail, including credit-funded tier changes. Free days don't count                  |

Member keeps counting after the first month. Each `paid` row in `membership_payments` counts from its start to its end or the next paid start, whichever comes first. This includes the whole current period and excludes free extensions. Divide the total by 30 days and round to the nearest month, with a minimum of one for any paid history.

The bet stats (trades, markets, days, sales and limit orders) read the account's first 500 bets and orders. Only those placed in mana markets and not via the API count, but API bets and bets in other currencies still use up the 500. Arbitrage legs, redemptions and automatic full-set redemptions (`isAutoRedemption`) don't use it up and never count, but the read stops after 3,000 rows in all. These limits also apply to pre-launch accounts. The remaining counts stop at their top milestone. Wins shows at most 3.

Once an account has 500 [counted trades](../user-stats.md#how-trades-are-counted) and is at least 10 days old, the profile and claims skip the bet read (Tod, 19 Dec). The database checks the account's age against the top Days Active milestone. All five stats return exactly their top milestone. Only the owner gets `starterTradeStatsUntracked: true`. Cards show a check and “Done”. Pins show no count. Until both cutoffs are met, the first bets still decide progress, even if API or cash bets filled the window. The launch backfill always uses the raw counts.

For pre-launch accounts already past both cutoffs, the [one-off autoclaim](#one-off-autoclaim-at-500-trades) records missing steps with no prize, subject to the exceptions below. Accounts that reach 500 later or were created at or after launch claim with the usual prizes.

From launch, `set-push-token` stops paying the automatic M1,000 bonus for everyone. Turning on push earns Stay in the Loop. Only a token in the format the push sender accepts (`Expo.isExpoPushToken`) counts, so any other string sent to `set-push-token` earns nothing (Tod, 17 Dec). The format can still be copied by a script. An old `PUSH_NOTIFICATION_BONUS` transaction counts as having reached the milestone even if its token was later removed. The backfill records that milestone with zero mana and zero freezes. On ordinary claims, the payout also checks for that transaction and withholds Stay in the Loop's M500 if the account already received the old bonus.

Newcomer pays M50 to accounts created at or after the launch timestamp. Older accounts hold the Account Age milestones they reached before launch, each from its UTC calendar anniversary, and are paid nothing for those. Nothing is stored for them: the API adds them to the account's claims whenever it reads them (`getAutomaticClaims`, merged in `getTrophyClaims`), and `getMilestonePrizesFor` leaves them out of every prize. Later anniversaries are claimed and paid as usual; claiming one also records the held ones below it, still unpaid. Until a launch time is set, every account counts as older.

Navigation and the Trophies tab share claim counts and unlock notifications. Missing badge art falls back to the milestone emoji.

Markets Viewed pays M10, M10, M25 and M50. It is easy to farm, and that's fine (Tod, 1 Dec): opening markets is what new accounts should do. A promoted view counts too: no card sends one today, so a promoted view is always an opened market. Market views are private (`user_contract_views` is readable only by its owner), so other viewers get the views count only as far as the account's claims show. For Markets Viewed, Stay in the Loop and Member, visitors see receipts in `rewarded` only for claimed milestones (`getPublicRewarded`). A receipt could otherwise reveal a private stat after an admin removes a claim. Opening a market triggers no bet, so while a Markets Viewed step is left, the nudge provider reads the Getting Started stats again 5 seconds after each page change (a change inside 30 seconds of the last read waits for the end of them), so its unlock toast shows without a bet. The API queues view writes; one that lands later still shows at the next page change.

Open Your Quests and Loan Chest are claimable lessons. Loading Quests from Home or the trophy counts. Loan Chest appears once the account is 48 hours old, just before Days Active. Acknowledging the explanation counts without drawing a loan. These opens are private until claimed. The authenticated progress endpoint only records these two steps. The launch backfill ignores them. Neither has a prize or a payment receipt. Each counts as a normal claimed milestone for pin slots.

The "Next trophy" box follows `ONBOARDING_ORDER` in `common/src/trophies.ts` (Tod, 1 Dec): First Trade, Look Around, Open Your Quests, Pick Your Topics, First Sale, Limit Order, Window Shopper, Called It, then the rest. The Days Active steps come last, so the box never tells someone to come back tomorrow. "Ready to claim" lists in the same order.

Every trophy card shows a short line saying what to do (`description`). Clicking the badge or the name opens the trophy's explanation (`about`, and `link` where there is one), for anyone viewing. Hovering or tapping a prize chip, or a Collect button, says the prize in words and what a streak freeze or a membership is.

`get-user-trophies` returns `starter` only to the owner (`preferAuth`, so the page waits for sign-in). Visitors receive `memberMonths` only while the owner has a Member claim. The card and profile pin show that count. For other starter trophies, `getPublicStarterStats` uses the highest claimed threshold for progress. The 500-trade rule can unlock a step below its target, so visitors always see “✓ Done” on claimed trade steps and no count on their profile or hovercard pins. The page keeps what it was sent per profile and per viewer (`web/hooks/user-trophies-store.ts`), so a sign-in, a sign-out or an account switch reads the profile again as the new viewer.

## Prizes

`common/src/trophy-prizes.ts` holds the prize table. A prize can mix mana, streak freezes and free membership days.

| Source                        | Prize                                                                             |
| ----------------------------- | --------------------------------------------------------------------------------- |
| Lifetime milestone            | By tier colour (`LIFETIME_PRIZES_BY_TIER`), the same in every ladder              |
| Leagues, Account Age          | The colour's prize with its mana swapped for one streak freeze                    |
| Legacy Charity                | Nothing: only accounts from the ended program can hold it                         |
| Getting Started milestone     | Its own entry in `MILESTONE_PRIZES`                                               |
| Prediction Streak, Close Call | Their own entries in `MILESTONE_PRIZES`                                           |
| Newcomer                      | M50 for accounts created at or after launch; older accounts hold it automatically |
| Held at launch                | Account Age, Prediction Streak, Leagues and Best Season pay nothing               |
| Getting Started at launch     | Reached steps pay nothing except Member and Bring a Friend                        |

Every account collects prizes except bots and the accounts in `BANNED_TRADING_USER_IDS` (banned from trading before `user_bans` existed, so they have no ban row). Those can claim, and are paid nothing. A milestone pays once per account, ever. Claiming a milestone also pays the unpaid ones below it. Only newly inserted receipts pay, so a zero-prize receipt from launch rules out any later payment for that step. Net Worth pays a tier only while the account is at or above it.

Standing follows `getPrizeStanding`, from the account's effective tier at the time it is paid:

| Standing                                 | Mana | Freezes | Membership days |
| ---------------------------------------- | ---- | ------- | --------------- |
| Any account not flagged or bonus-blocked | 1x   | Yes     | Yes             |
| Bonus-blocked (`reduced`) or flagged     | 0    | No      | No              |

Membership pays no more than 1x. A flagged or bonus-blocked account can still claim trophies, but collects nothing, whatever membership it holds, paid or free (Tod, 29 Nov): unlike quests, streaks and referrals, a membership doesn't lift the flag here. Its prizes are not recorded, so they pay in full once its standing clears and it collects them. Bots and accounts on the old trading ban list get no prizes at all.

Freezes go to `users.data.streakForgiveness`. Trophies fill them up to 30 held (`TROPHY_FREEZE_LIMIT`, Tod, 29 Nov), lowest milestone first, under the claim's row lock; the shop's lower limits apply to buying only. A freeze a claim can't fit is recorded as not paid and never pays later. The limit is on what an account holds when it claims: a milestone not yet claimed keeps its freeze (Tod accepts this). The cards preview the trim against today's room, each card on its own. Free membership days keep every benefit.

Member (`starter-membership`) pays seven days of the tier the account pays for, even during a higher free upgrade. Both the preview and the writer check `getActivePaidSupporterEntitlement`. The paid row must be enabled and have no expiry, have time left, or be less than 25 hours overdue with automatic renewal on. Free rows and legacy paused snapshots alone do not count. Without paid access the claim returns `skipped` and writes no reward row. The days stay collectable on the trophy. After subscribing, use Collect to add them to the paid plan.

### Membership prize previews

The trophies tab, cards, onboarding, unlock toasts and claim dialog share the owner's standing, entitlements and grant view through `TrophyPrizeContext`. The first tab view or relevant unlock requests the private view. Membership lines wait for it to load. Claim buttons include all unpaid lower milestones through `getTrophyClaimPrize`. A future milestone shows only its own reward.

`previewMembershipPrize` in `common/src/membership-prize.ts` takes the membership parts, account standing, entitlements, owner grant view and time. It returns one result per part in input order. It uses the same tier comparison, integer conversion, and settlement order as the writer. Existing free time keeps its place. An older banked grant wins at equal tier. Extensions go through even with free time running. When several parts extend a plan, they show the same final renewal or end date.

| Account claiming three Pro days       | Reward line                                  | Outcome                                           |
| ------------------------------------- | -------------------------------------------- | ------------------------------------------------- |
| No membership                         | 3d Pro                                       | `started`                                         |
| Paid Premium and one pending Plus day | +18h to your Premium                         | `applied`, with 19.2 hours added across the batch |
| Free days already running             | 3d Pro (hover: after your current free days) | `banked`                                          |
| Paid Plus                             | 3d Pro upgrade                               | `started`                                         |
| Paid Pro                              | +3d to your Pro                              | `applied`                                         |
| Paid Premium                          | +18h to your Premium                         | `applied`                                         |

The owner view reports `hasPendingRewards` for unsettled parts without a grant receipt. Its `pendingRewards` list contains the eligible parts with their source IDs, tiers and days. The view and settlement share the standing checks, paid Member eligibility and priority order. The preview combines those parts with the new claim, highest tier first, then longest, then oldest. Each conversion rounds down separately. Only this claim's parts appear in the reward line, while the final expiry includes the whole batch. Collecting a pending Member reward retries the same part once.

While the owner's membership preview loads, cards and Getting Started show a loading message and disable Claim or Collect for rewards that include membership days. A failed request offers Try again. Mana and freeze rewards with no membership part stay available.

The chip and Collect button share the hover and accessible description. Durations use days from one day up, hours below a day, floored to one decimal. A Member prize without a plan says the days are saved until subscription. Paused starts also show saved days. Accounts that receive no prizes keep their existing display. Their membership preview is `none`. The optional grey `alternative` line has no current caller.

The pop-up and owner-only `paidPrizes` read the same committed grant status, duration, upgrade tier and applied milliseconds. A checkout can convert the unserved portion of a started grant before that read. The claimed card uses the recorded benefit, for example `+18h to your Premium claimed`. Summaries group by outcome, benefit kind, grant tier, paid tier and immediate or waiting start. Only the current paid tier shows a renewal or end date. A pending part still says it is on its way. A later purchase, lapse or change in standing can change what the server actually grants after a preview.

### Collecting on a milestone claimed earlier

A milestone claimed before prizes existed, or left unpaid by the account's standing, shows Collect. For every trophy but Net Worth, `claim-trophy` then skips the stat check: the stat may have dropped since the claim (a deleted market, a lost referral), and the claim stands. It pays the unpaid prizes of the claimed milestones at or below the one asked for, and never claims or pays an unclaimed one. Net Worth keeps its check of the current snapshot. A milestone not claimed yet keeps the stat check. Raising the threshold of a shipped milestone ID would let old claims collect the new prize, so don't.

### How a prize is paid

`user_trophy_rewards` has one row per payment or zero-prize receipt, keyed by user, trophy and milestone. No API path deletes a row, and an admin unclaim keeps it. An admin unclaim of Account Age leaves an older account's automatically held milestones, and the pin while any are held. `2026112801_trophy_prizes.sql` adds what each row paid: mana, freezes, the effective tier, and the membership tier, days, status (`none`, `pending`, `granted` or `skipped`), outcome, grant ID, and the retry count and next retry time. Rows from before it keep null mana and freezes. Their amount is on the transaction in `txn_id`.

`claim-trophy` locks the user's row, inserts the claims, then inserts the reward rows with `on conflict do nothing`. It pays only the rows it inserted, in the same transaction: one `TROPHY_REWARD` transaction for the mana and one update for the freezes. Membership days are written as `pending`. The balance and freeze count are broadcast after commit.

After commit, settlement takes the user's bet queue slot and opens one retried serializable transaction. It locks all supporter rows, reads and locks the account's pending parts, then rechecks standing. It inserts one grant per eligible part using source `trophy` and source ID `<trophy>/<milestone>`. It advances the bank once, floors each conversion independently and records the outcomes before releasing the locks. A renewal can run before or after that transaction. The reward row records `granted` and the outcome below.

| Outcome     | Meaning                                                      |
| ----------- | ------------------------------------------------------------ |
| `started`   | A free membership or higher-tier upgrade is running          |
| `applied`   | The days extended the paid membership                        |
| `banked`    | The days are saved for a later start or extension            |
| `capped`    | The 30-day cap left nothing (only grants from before 29 Nov) |
| `duplicate` | An earlier attempt made the grant, and it has since ended    |

Pending parts enter the bank highest tier first, then longest, then oldest. A failure rolls back the entire batch and leaves it pending. Two paths retry and both are safe to repeat.

1. Every later claim by the account settles its pending rows before answering.
2. The main scheduler's `settle-trophy-prizes` job runs every two minutes. It takes up to 100 accounts with a pending row that is due, oldest first, and settles all their pending rows. A row is due one minute after it was written. After a failed pass the account waits 2, 4, 8 minutes and so on, up to 6 hours, and each failure is logged as an error. The job asks the API to broadcast a membership it started or extended, as the membership grant job does.

The account check covers the entire transaction snapshot after the wait for the queue slot. Member access is checked again under the supporter locks. If it lapses while an already pending prize waits, the part stays pending and collectable. It appears in `rewarded` and the owner's paid history only after a grant exists. Collect or the scheduler can settle it when access returns. A bot, a deleted account, one in `BANNED_TRADING_USER_IDS`, or one with a ban that stops a claim (posting or trading) has the part recorded as `skipped` and gets no grant. One that has been flagged or bonus-blocked since keeps the part pending: the sweep tries it again with the usual back-off, and grants it once the standing clears (Tod, 29 Nov). A stored `skipped` status is final. A grant an earlier attempt already made is still recorded as it is.

`claim-trophy` returns `prize: { mana, freezes, membership: [{ tier, days, grantedDays, outcome, benefit? }] }` beside `rewardAmount`. `outcome` can also be `pending` (still to be granted) or `skipped` (days of a paid tier the account doesn't have, or an account that could no longer be paid). `rewarded` lists paid milestones for every account, in `claim-trophy` and `get-user-trophies`.

## Deploy

Production needs every SQL file below from `backend/supabase/migrations/`, in this order, before the API deploy. Run each in the SQL editor on its own.

Live trade counters (`user_stats`) and the completed trade backfill are prerequisites. Both are on prod (backfill finished 24 Nov).

1. `2026112210_trophy_milestones.sql`, `2026112211_trophy_milestone_rewards.sql`, `2026112212_streak_rank.sql`.
2. `2026112401_old_post_comments_user_id_idx.sql` and `2026112501_user_reactions_comment_likes_idx.sql`. These build indexes concurrently, so run each outside a transaction, then verify both (below).
3. `2026112502_trophy_ladders_v2.sql`.
4. `2026112503_membership_grants.sql`. Right after it, pause free membership days until every API and main-scheduler instance runs this code:

   ```sql
   insert into
     system_trading_status (token, status)
   values
     ('MEMBERSHIP_GRANTS', false) on conflict (token) do
   update
   set
     status = excluded.status;
   ```

5. `2026112801_trophy_prizes.sql`, then `2026120210_trophy_starter_backfill.sql`. Both use a five-second lock timeout; rerun one if its lock times out.
6. `2026121410_membership_payments.sql` on its own, then `2026121411_membership_payments_backfill.sql` separately, then `2026121412_membership_upgrade_notices.sql`.
7. Fix the portfolio snapshots before this API goes live. This branch's API is what makes Net Worth prizes claimable (only Getting Started and the held ladders wait for the launch time), and an old-writer snapshot can count a sold position twice. #4411 changes only the portfolio writer, which runs on the main scheduler and in scripts.

   1. Merge #4411. Deploy the main scheduler from main at that merge. The deploy command returns before the new container runs: on boot Docker restarts the old container, and the startup script replaces it only after pulling the new image. Before counting on the daily pass (the new container must be up before 12:20 UTC) or starting a script pass, check that it is running: the serial output has `cos-container-startup: launching scheduler from <image>`, whose tag ends in that merge's short sha, then `cos-container-startup: scheduler started`.
   2. Run one full pass with the new writer. If that deploy was before 12:20 UTC, the daily `update-stats` job does it: it starts at 12:20 UTC (4:20 AM Los Angeles) and, as its last step, recalculates every account that has a `lastBetTime` and a contract-metric row on an unresolved market, with or without shares (45,945 accounts; the pass ended 12:48–12:57 UTC on 12–15 Dec and at 13:57 UTC on 16 Dec). Otherwise, or to go sooner, run `NEXT_PUBLIC_FIREBASE_ENV=PROD yarn --cwd=backend/scripts ts-node recalculate-all-uph.ts` (about 17 minutes on the scheduler VM; 25 to 35 from a machine outside the US, because it downloads about 5 GB of query results; it prints a `Processed chunk` line per chunk) from a checkout of that merge whose Firebase project is prod: it uses the local checkout's writer, and its startup output must have `Initializing connection to mantic-markets Firebase...` and then `Connecting to postgres at db.pxidrgkatumlvfqaxcll.supabase.co:5432`. Without the prefix it follows the checkout's Firebase project, and a dev checkout finishes on dev. Either way, check that it logged `Completed processing. Results: …` with `Average attempts per chunk: 1.00` and `Skipped chunks: 0`, or run the script again: a chunk that fails three times is skipped and the pass still returns, and a retried chunk can leave an insert unfinished. Also check that neither the main scheduler's log since the #4411 deploy started nor the script's output has `Error inserting user portfolio history`. A failed insert is only logged: the writer has already cached the new portfolio, so later passes in that process see the account as unchanged and only move its stamp, past D, and the listing below misses it. If the scheduler's log has one, restart the main scheduler (its cache goes with the process), run `recalculate-all-uph.ts` (a fresh process reads portfolios from the database) and repeat the listing with the new D; from then on, search the scheduler's log from that restart. If the script's output has one, run the script again.
   3. With D the UTC start of that pass, written with `+00` (for example `'2026-12-17 13:40:45+00'`; a bare time is read in the session's time zone), list the fresh snapshots with positions or loans that could pay and weren't rewritten (investment value is net of loans, so it can be 0 with positions held). Expect a handful (3 against the 16 Dec pass). Each listed account is refreshed, checked or accepted by Tod:

      ```
      select user_id, last_calculated, balance + investment_value as net_worth
      from user_portfolio_history_latest
      where last_calculated >= now() - interval '72 hours' and last_calculated < 'D'
        and (investment_value <> 0 or coalesce(loan_total, 0) <> 0)
        and balance + investment_value >= 2500;
      ```

   4. Merge main into this branch (this can happen earlier). Only after steps 2 and 3, and with the scheduler's log still free of that error right before, deploy the API, then the main scheduler, from that commit, which must include #4411, before the launch time.

   A main scheduler deploy restarts the VM, so a deploy or restart between 12:20 UTC and the daily job's own `Completed processing` line in the scheduler's log (not the script's) ends that day's `update-stats` run, which doesn't run again until the next day. API deploys don't affect it.

8. Once every instance is new, set `MEMBERSHIP_GRANTS` back to true (the same statement with `true`). Free days, including Member's seven, wait while it is off. Rerun the payments backfill after the old writers have stopped. See `dev-docs/membership-grants.md`.
9. Before the launch time, preview the Getting Started backfill with `--limit=100`; at the launch time, start it with `--apply` (below).
10. Merge web after the launch time. Web deploys on merge, so the API must be live first: the new page asks every account to collect, and an older API would pay nothing. Signup pages built before launch would show the old starting balance.

Held ranks first appear after a successful nightly run. Verify both concurrent indexes before continuing:

```sql
select indexrelid::regclass, indisvalid from pg_index
where indexrelid in ('user_reactions_comment_likes_by_owner'::regclass, 'old_post_comments_user_id'::regclass);
```

If one is false, run `drop index concurrently <name>;` outside a transaction, rerun its migration and verify again.

### Getting Started launch

1. The marker table (`2026120210_trophy_starter_backfill.sql`) is already in from the prize rollout above. (Dev ran the same SQL as `2026112901_trophy_starter_backfill.sql`; it was renumbered because a sports migration on main has the same number.)
2. Set `STARTER_TROPHIES_START_TIME` for the environment in `common/src/trophy-launch.ts` and deploy the API before that instant. Deploy web with the same value. Production launches at 17:30 UTC on 17 December 2026 (04:00 on 18 December in Adelaide), and dev uses 1 November 2026 at 00:00 UTC. At launch, new accounts can claim immediately. Until an older account's backfill commits, claims for Getting Started, Prediction Streak, Leagues and Best Season return HTTP 409. The web hides these cards and excludes them from claim counts and unlock toasts while `starter` is null. Other ladders stay available.
3. Either point `TROPHY_STARTER_LAUNCH_DATABASE_URL` at a read-only, point-in-time copy of this environment's database at the launch instant (kept unchanged across retries; the script refuses a copy whose newest account is after launch or more than an hour before it), or pass `--live`. Mutable values such as follows, push tokens and order fills can't be reconstructed from their current rows, so only a copy keeps the boundary exact. Both modes skip Member and Bring a Friend. With `--live`, progress on backfilled ladders between launch and the account's turn counts as pre-launch and pays nothing. A stat that drops in that window can become payable again. The script does accounts that bet in the last 30 days first (prod: about 3,600, 8 at a time), then everyone else (about 207,000, 16 at a time by default), to keep that window short. Run it right at launch.
4. Select the live destination with Firebase and set `NEXT_PUBLIC_FIREBASE_ENV` to its environment (`DEV` or `PROD`). Before the launch time, preview 100 accounts with `yarn --cwd=backend/scripts ts-node trophies-launch-starter-backfill.ts --live --limit=100`. At the launch time, start the run with `--live --apply` and `TROPHY_STARTER_LAUNCH_DATABASE_URL` unset (a set copy URL is read instead, even with `--live`); it prints `Reading live stats (--live), recently active accounts first.` A full preview started then could take hours before any account is marked.

A dry run works before launch too. It writes nothing, and its counts are an estimate of progress so far. Time it first with `--limit=100`: the progress lines show accounts per second. Most of each account's time is spent waiting on round trips, so where the script runs sets its length. From a machine far from the database (such as Adelaide, about 0.2 s a round trip), the run can take most of a day. `--concurrency=N` (1 to 20, default 16) sets how many accounts run at once after the first pass; each uses up to two of the script's 40 connections. An account that fails is logged and skipped. It has no marker, so running the script again retries it, and the script exits with an error until none fail.

The script refuses a source connection that row security filters on any table the backfill reads, including `leagues` and `leagues_season_end_times` (`assertStarterStatsReadable`). Missing rows could otherwise leave a historical prize payable. Use the table owner or a role with `bypassrls`.

Stay in the Loop and Markets Viewed read private stats. For those steps the backfill records only a zero-prize receipt. The owner can still claim the badge for no prize. Member also reads a private stat, but gets neither a receipt nor a claim from the backfill.

The script pages by user ID, processing three accounts concurrently with a launch copy, and 8 then 16 with `--live`. While an account waits for its turn, the push modal can still mention Stay in the Loop, and a tab loaded before its turn needs a refresh. For each pre-launch account the script reads all launch stats from the selected source, then locks the live user row and writes the historical claims, zero-prize receipts and processed marker in one destination transaction. Existing payments keep their original values. Accounts with no reached milestones also get a marker. A restart uses the same launch copy and skips committed markers. The summary counts processed accounts and newly recorded zero-prize milestones by trophy.

Prediction Streak, Leagues and Best Season (`PRELAUNCH_HELD_LADDER_IDS`) already had streak or league rewards. The backfill claims every milestone reached at launch for zero mana, zero freezes and no membership. It shares the live achievement query in `backend/shared/src/streak-and-league-stats.ts`. The longest streak includes streak bonuses, the longest ended streak and the current one. League level uses all seasons, including the current one. Best Season counts only completed seasons. Later milestones pay normally. For example, a 120-day streak at launch earns through Blaze, so reaching 200 days pays only Wildfire.

A launch copy captures each stat as it stood at launch. A stat reached and then undone before launch gets no receipt, so reaching it again after launch pays its prize once: a topic unfollowed (Pick Your Topics, M25), a push token removed by an account that never had the old bonus (Stay in the Loop, M500 and a freeze), the qualifying market unlisted or made private (First Question, M100), or a winning market unresolved (Called It M100, Hot Hand M150). Each pays at most once per account.

Account Age needs no backfill: the milestones reached before launch are computed from the signup date. Whether one pays is fixed by its anniversary, not by when it is claimed (`getNoPrizeMilestones`), so a claim that crosses an anniversary can't pay for it, and before a launch time is set no Account Age milestone pays an account.

Dev ran the starter-only backfill with `--live` on 2 December. All 1,277 older dev accounts already have markers, so rerunning the script skips them. Test the expanded backfill with an unmarked pre-launch fixture.

### One-off autoclaim at 500 trades

The script reads the first bets of up to about 3,000 accounts. Run outside the daily stats jobs (roughly 12:00 to 14:00 UTC). Watch database CPU and use `--concurrency=4` if it climbs. The default is 8 workers and the maximum is 20.

1. Merge the PR first. Web treats `starterTradeStatsUntracked` as optional, so owners keep seeing today's counts until the API changes.
2. Select the production Firebase destination and set `NEXT_PUBLIC_FIREBASE_ENV=PROD`. Run `yarn --cwd=backend/scripts ts-node trophies-autoclaim-long-history.ts` and check the counts. An optional `--limit=100` previews a sample. The dry run takes the same locks as apply and writes neither records nor a file.
3. **Right before the API deploy**, run `yarn --cwd=backend/scripts ts-node trophies-autoclaim-long-history.ts --apply` without a limit. Before processing any account, the script saves the candidate IDs as a JSON array in `trophies-autoclaim-candidates.json` in its working directory. Git ignores this file in `backend/scripts`. Keep the full path the script prints. A plain `--apply` refuses to run while the file exists. If two runs start together, only the one that creates the file processes accounts.
4. Fix any failures before deploying. On **every retry** use `yarn --cwd=backend/scripts ts-node trophies-autoclaim-long-history.ts --apply --ids-file="<full path from the first apply>"`. Omit `--limit`. A fresh selection could include accounts that crossed 500 since the first apply.
5. Once the run succeeds, deploy the API from a clean checkout of `main`. Keep the IDs file outside that checkout. Running this autoclaim after the API deploy would take prizes from accounts that crossed 500 since deployment.

The script selects non-deleted accounts created before launch with at least 500 counted trades and at least 10 days of account age. Bots are included and never paid. It skips accounts with no missing steps, then rechecks eligibility and rereads both bet ranges under the user lock for the rest. Each new zero-prize receipt adds a claim. Existing receipts stay untouched, so a retry preserves admin unclaims.

The locking transaction allows up to 5 seconds to acquire a lock and 10 seconds per statement. On timeout, PostgreSQL rolls back the transaction and the script counts the account as failed. If this happens during apply, retry the account from the saved file as in step 4.

The following steps stay payable under the usual mana-market and non-API rules.

- Any step the first 500 bets now show. The launch backfill already recorded steps reached at launch. Only activity since launch can change those first 500 bets. An order among them can fill, or new bets can enter the window if the account had fewer than 500 bets at launch. Any step newly visible in those bets was earned after launch.
- Limit Order for an order placed on or after launch that has filled, even partially. A limit order placed before launch and outside the first 500 bets is recorded with no prize even if it filled after launch.
- First Sale for M10 or more sold in one market on one Pacific day on or after launch.

Markets Explored and Days Active have no other exception. For all five trade trophies, visitors see “✓ Done” on claimed steps and no count on pins.

### Dev only

Run this once on dev immediately after deploying v2. Some lifetime milestone IDs now have higher thresholds. Removing their old claims prevents a 200-day Phoenix from becoming a 1,000-day Phoenix. Production has no pre-v2 claims.

```sql
delete from user_trophy_milestones
where
  trophy_id not in (
    'starter-trades',
    'starter-markets',
    'starter-days'
  )
  and (trophy_id, milestone_id) <> ('account-age', 'newcomer');
```
