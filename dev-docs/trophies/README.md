# Trophies

The 14 main trophies have 126 milestones. The ten-step Spectrum runs from green through teal, blue, indigo, purple, pink, crimson, orange and gold to prismatic. Net Worth has nine steps and skips teal. Legacy Charity keeps six colours (green, blue, purple, crimson, gold and prismatic). Close Call has one step. The 12 Getting Started trophies have 27 additional milestones.

`common/src/trophies.ts` defines thresholds, titles, claim eligibility and pin rules. Claiming records the selected milestone and all lower ones in `user_trophy_milestones`. The records last. Each milestone pays its prize once (see [Prizes](#prizes)). Retired IDs are ignored. Keep IDs stable after launch. Milestone IDs use lower-case letters, digits and hyphens only.

**Net Worth** shows the highest tier covered by the latest portfolio snapshot, starting at M2,500 for Minnow and ending at M500,000 for Whale. It adds mana balance and investment value from the same snapshot and rounds down to whole mana. Investment value already accounts for position loans. The live stat uses the latest available snapshot at any age and is zero before the first one. A claim checks that value inside its transaction, with no holding period. A fresh snapshot (at most 72 hours old) can also raise the stored peak, both at claim time and in the nightly job.

A drop lowers the displayed Net Worth tier. A higher previous tier appears as history. Below Minnow, a pinned badge shows the best tier in grey with a **Best** label. Claims still count towards the showcase slots. Other claimed milestone badges last, including Prediction Streak, which measures the longest-ever streak.

**Account Age** uses UTC calendar anniversaries at signup, 1, 3, 6, 12 and 18 months, then 2, 3, 4 and 5 years. The live stat expresses completed months plus the elapsed fraction of the current month in years. A January 31 signup reaches one month on the last day of February at its signup time.

**Close Call** has one milestone: a streak freeze saved your streak. The nightly `reset-betting-streaks` job adds one to `users.data.streakFreezesUsed` in the same update that uses the freeze, so saves from before that job's deploy don't count. The trophy has no nightly title.

**Charity Giveaways** adds up the mana an account has spent on charity giveaway entries (`charity_giveaway_tickets.mana_spent`), from Entry Holder (M100) to Saint (M100,000). Entries are paid from the balance and never refunded, so the total only rises. Entry Holder pays its M100 back, with green's freeze; the other steps pay by colour. It is ranked; **Legacy Charity**, which counts the old program's donations and can't grow, is not. Use sweepstakes wording for it: "entries".

**Best Season** is the most mana an account earned in one league season (`leagues.mana_earned`), counting finished seasons only (`leagues_season_end_times.status = 'complete'`; Tod, 1 Dec): a running season's earnings move both ways until it ends. Payday (M250) to All-Time Great (M250,000). It is ranked, and pays membership days only (Tod, 1 Dec), since leagues already pay mana prizes: a day of Plus for each of the first two steps, rising to 14 days of Pro at the top. Its badge art, and its Super, Mega and #1 art, are still to come (`ART_PENDING` and `RANK_ART_PENDING` in `trophies-art.test.ts`).

**Profitable Markets** runs from Lucky (10), Steady (25), Savvy (50), Shrewd (100), Tactician (250), Sage (400), Seer (500) and Sharpe (750) to Clairvoyant (1,000) and Oracle (2,000). Talent Scout requires 25 qualifying referrals.

Owners can browse all milestones. Visitors see claimed trophies, current Net Worth and nightly titles. Showcase pins are stored in `user_showcase`. Slots open at 0, 10 and 25 claimed milestones. A pin can show a claimed trophy or the current league badge.

## Nightly titles

The main scheduler runs `update-trophy-ranks` at 4:10 AM Los Angeles time after the achievement refreshes. Any score that has reached the trophy's first milestone can rank (Tod, 29 Nov). The title takes the name of the milestone the score has reached, so the 20th holder at Guardian Angel is a Super Guardian Angel and the top five Saints are Mega Saints. The Super, Mega and #1 pin art is drawn from the top milestone and shows only for a score at that milestone; other holders keep their milestone's art inside the rank ring. A rank that is no longer held shows as "Best rank: #N". For Net Worth, a recent `lastBetTime` proves activity without a lookup. Nobody below the 25th such eligible score can make the top 25, so only accounts at or above it get the bet and order lookups.

| Trophy             | Ranked value                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Net Worth          | Latest qualifying portfolio snapshot for an active trader                                                                    |
| Prediction Streak  | Longest of the paid bonus streak, longest ended streak and current streak, from the 3:40 AM transactions view                |
| Profitable Markets | Resolved, undeleted, non-cancelled mana markets where the user's finite summary profit exceeds M0.00000001                   |
| Markets Created    | Public, undeleted mana markets you created with at least 10 traders, excluding polls and bounties                            |
| Creator Popularity | All-time creator traders, counted once per market                                                                            |
| Liked Comments     | Distinct visible market or legacy post comments by the holder that another eligible person liked                             |
| Leagues            | Silver, Gold, Platinum and Diamond score 1–4. Each Masters season adds one to 4. GOAT requires 8 Masters seasons (level 12). |
| Charity Giveaways  | All-time mana spent on charity giveaway entries                                                                              |
| Best Season        | Most mana earned in one finished league season, in whole mana                                                                |

For Net Worth, an active trader has placed a trade or order in the last 90 days, or has an open order that can still fill. The 90-day window runs from placement and includes perpetuals orders and maker orders that have since filled. To qualify through an older open order, the holder needs at least M1 in spendable mana and trading must be enabled for the market's token. The order must have remaining quantity, be uncancelled and unexpired, and be on a market that is still trading with an unresolved answer if it specifies one.

Ranked accounts must be people. Bots, deleted accounts, accounts in `BANNED_TRADING_USER_IDS` and users with active bans other than mod alerts are ineligible. The migration seeds `trophy_rank_exclusions` with the production IDs of `@Manifund`, `@Manifold`, `@ManifoldSports`, `@ManifoldPolitics`, `@MNX` and `@predyx_markets`. The same person rules apply to likers and qualifying referrals independently of that exclusions table.

Markets Created uses `contracts.unique_bettor_count`, which includes bot traders. The streak rank reflects the last successful `mv_ach_txns_achievements` refresh.

Equal scores share a rank and the next one is skipped (1, 2, 2, 4), so there can be more than one #1, five Megas or 25 Supers (Tod, 29 Nov). First place holds #1, ranks 2–5 hold Mega and ranks 6–25 hold Super. The prefix goes before the name of the milestone the score has reached, such as Mega Whale or Super Guardian Angel. Held titles appear automatically above the pins. A pinned trophy shows its title and that milestone's art too, except a Net Worth pin whose live tier has moved since the nightly run: it shows the live tier inside the title's ring. Falling out removes the title, and the trophy card shows the best rank previously held ("Best rank: #20").

| New table                | Contents                                                                    |
| ------------------------ | --------------------------------------------------------------------------- |
| `trophy_rank_exclusions` | Private holder exclusions and their reasons                                 |
| `user_net_worth_peaks`   | Private positive high recorded by a claim or nightly run, and its timestamp |
| `trophy_ranks`           | Public current holders, values, ranks and a single publication timestamp    |
| `trophy_rank_state`      | Public timestamp of the latest publication, including a run with no holders |
| `user_trophy_rank_peaks` | Public best numeric rank, first ranked time and time of the best rank       |

A session advisory lock serializes nightly publishers. Each run samples net worth and computes all ranks in one read-only, repeatable-read transaction. A read-committed transaction publishes the sampled highs, ranks, best ranks and publication time together. A higher peak recorded by a concurrent claim wins. `get-user-trophies` reads ranks, peaks, claims, starter progress and pins in one snapshot.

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
- The portfolio writer read positions before it read cash, so a sale between those reads could count both the position and its proceeds. #4411 reads both in one snapshot and must be merged and deployed before this PR.
- The writer updates its in-memory portfolio before the history insert succeeds. If the insert fails and the portfolio stays the same on the next run, the writer can advance `last_calculated` on the old row. Stale values can then pass the 72-hour freshness check for peak recording and ranks.
- Two legacy multiple-choice markets in production have `isResolved` set in their data and a null contract `resolution`. Profitable Markets skips both, so profitable holders receive no credit for either market.
- The nav count and unlock toasts cover milestones that are reached and unclaimed. A milestone claimed before prizes existed has a prize to collect, and only its trophy card says so.
- A prize's membership days skip the 30-day cap on free days held (Tod, 29 Nov: `grantMembershipDays` with `uncapped`). Every grant is banked in full and waits its turn: banked grants start highest tier first, then oldest, and lower-tier days wait while the account pays for a higher tier, until that membership ends. Same-tier free days that start as others end send no "ending soon" notice, and trophy grants start quietly (`quietStart`): once a settlement pass has granted an account's pending days, it sends the notice for the account's current membership (`writeCurrentExpiryNotice`, the usual 3-day window and same-tier skip), so the notice sees the whole queue. It waits while a failed part is retried, but not for parts a flag holds. The daily expiry check still runs. Accepted: that check can fire in the moment between two grants of one claim and name too early an end; and a notice whose transaction fails isn't retried (logged), so a restored paid membership with under 2 days left can end unwarned (free days are still caught by the daily check). Within one claim the best tier is granted first. If an admin pauses grant starts after that day's check, a member whose queued days can't start gets no warning. Days a cap trimmed before this change stay as recorded.
- Mega pays 30 Premium days and Super 14 Pro days. An account that reaches Mega before it was paid for Super is granted Mega first; Super's days queue behind it.
- A flagged or bonus-blocked account's prizes stay unrecorded and pay in full once its standing clears. Membership days already pending when an account is flagged or bonus-blocked wait too, and are granted once it clears.
- Net Worth is claimed against the current snapshot, also when collecting: a flagged account that claimed a tier and has since dropped below it collects that prize once it's back at the tier.
- Rank title prizes arrive with no notification of their own.
- During a web deploy, a tab still running the older bundle doesn't know a newly added trophy (Markets Viewed, Best Season). Saving pins there drops such a pin made in a newer tab. Accepted: rare, and the pin can be added again.
- The scheduler's freeze and balance changes reach an open browser through the membership relay, which doesn't carry the freeze count. Rank title prizes pay no freezes today.

## Onboarding

Every account can earn Getting Started trophies after launch. Accounts created before launch receive claims for the starter milestones they had already reached, each with a zero-prize receipt, from the launch backfill (see Getting Started launch below). Later milestones pay their usual prizes (Tod, 4 Dec: what an account had done before launch pays nothing; what it does after pays as for anyone). The profile and claim endpoint both use `getStarterStats`.

New accounts start with M500 (`STARTING_BALANCE`, M1,000 before trophy prizes); Getting Started pays more as they get going.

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
| Stay in the Loop | Stay in the Loop 1                                                          | A push token on the account, or the old push notification bonus                                              |
| First Question   | First Question 1                                                            | Public mana markets the account created with at least 5 traders, excluding polls and bounties                |
| Bring a Friend   | Bring a Friend 1                                                            | People who signed up with the account's referral. The person rules for likers and qualifying referrals apply |
| Member           | Member 1                                                                    | A `MEMBERSHIP_PAYMENT` from the account. Free membership days pay nothing, so they don't count               |

The bet stats (trades, markets, days, sales and limit orders) read the account's first 500 bets and orders. Only those placed in mana markets and not via the API count, but API bets and bets in other currencies still use up the 500. Arbitrage legs, redemptions and automatic full-set redemptions (`isAutoRedemption`) don't use it up and never count, but the read stops after 3,000 rows in all. These limits also apply to pre-launch accounts. A heavy trader whose first sale or limit order fell outside their first 500 bets cannot earn that trophy through later trades. The Next trophy card can keep asking for it. The other counts stop at their top milestone: Wins shows at most 3.

From launch, `set-push-token` stops paying the automatic M1,000 bonus for everyone. Turning on push earns Stay in the Loop. An old `PUSH_NOTIFICATION_BONUS` transaction counts as having reached the milestone even if its token was later removed. The backfill records that milestone with zero mana and zero freezes. On ordinary claims, the payout also checks for that transaction and withholds Stay in the Loop's M500 if the account already received the old bonus.

Newcomer pays M50 to accounts created at or after the launch timestamp. Older accounts hold the Account Age milestones they reached before launch, each from its UTC calendar anniversary, and are paid nothing for those. Nothing is stored for them: the API adds them to the account's claims whenever it reads them (`getAutomaticClaims`, merged in `getTrophyClaims`), and `getMilestonePrizesFor` leaves them out of every prize. Later anniversaries are claimed and paid as usual; claiming one also records the held ones below it, still unpaid. Until a launch time is set, every account counts as older.

Navigation and the Trophies tab share claim counts and unlock notifications. Missing badge art falls back to the milestone emoji. Markets Viewed has no art yet (`ART_PENDING` in `trophies-art.test.ts`).

Markets Viewed pays M10, M10, M25 and M50. It is easy to farm, and that's fine (Tod, 1 Dec): opening markets is what new accounts should do. A promoted market's page view is recorded as promoted and doesn't count. Market views are private (`user_contract_views` is readable only by its owner), so other viewers get the views count only as far as the account's claims show. Its claims stay public, unlike Stay in the Loop's and Member's. Other viewers don't get those two trophies' receipts in `rewarded` either unless the milestone is claimed (`getPublicRewarded`): a zero-prize receipt from the launch backfill would otherwise show that push is on or a membership was paid for. Opening a market triggers no bet, so while a Markets Viewed step is left, the nudge provider reads the Getting Started stats again 5 seconds after each page change (a change inside 30 seconds of the last read waits for the end of them), so its unlock toast shows without a bet. The API queues view writes; one that lands later still shows at the next page change.

The "Next trophy" box follows `ONBOARDING_ORDER` in `common/src/trophies.ts` (Tod, 1 Dec): First Trade, Look Around, Pick Your Topics, First Sale, Limit Order, Window Shopper, Called It, then the rest. The Days Active steps come last, so the box never tells someone to come back tomorrow. "Ready to claim" lists in the same order.

Every trophy card shows a short line saying what to do (`description`). Clicking the badge or the name opens the trophy's explanation (`about`, and `link` where there is one), for anyone viewing. Hovering or tapping a prize chip, or a Collect button, says the prize in words and what a streak freeze or a membership is.

`get-user-trophies` is public. It returns `pushEnabled` and `paidMembership` as they are only to the account's owner (`preferAuth`, so the page waits for sign-in). Anyone else gets what the account's claims already show: 1 once Stay in the Loop or Member is claimed, otherwise 0 (`getPublicStarterStats`). The page keeps what it was sent per profile and per viewer (`web/hooks/user-trophies-store.ts`), so a sign-in, a sign-out or an account switch reads the profile again as the new viewer.

## Prizes

`common/src/trophy-prizes.ts` holds the prize table. A prize can mix mana, streak freezes and free membership days.

| Source                        | Prize                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------- |
| Lifetime milestone            | By tier colour (`LIFETIME_PRIZES_BY_TIER`), the same in every ladder                           |
| Leagues, Account Age          | The colour's prize with its mana swapped for one streak freeze                                 |
| Legacy Charity                | Nothing: only accounts from the ended program can hold it                                      |
| Getting Started milestone     | Its own entry in `MILESTONE_PRIZES`                                                            |
| Prediction Streak, Close Call | Their own entries in `MILESTONE_PRIZES`                                                        |
| Newcomer                      | M50 for accounts created at or after launch; older accounts hold it automatically              |
| Done before launch            | Nothing. Getting Started steps get a zero-prize receipt; Account Age milestones are held       |
| Rank title                    | `RANK_TIER_PRIZES`: Super and Mega, once each per trophy. The #1 crown has no prize of its own |

Every account collects prizes except bots and the accounts in `BANNED_TRADING_USER_IDS` (banned from trading before `user_bans` existed, so they have no ban row). Those can claim, and are paid nothing. A milestone pays once per account, ever. Claiming a milestone also pays the unpaid ones below it. Net Worth pays a tier only while the account is at or above it.

Standing follows `getPrizeStanding`, from the account's effective tier at the time it is paid:

| Standing                                 | Mana | Freezes | Membership days |
| ---------------------------------------- | ---- | ------- | --------------- |
| Any account not flagged or bonus-blocked | 1x   | Yes     | Yes             |
| Bonus-blocked (`reduced`) or flagged     | 0    | No      | No              |

Membership pays no more than 1x. A flagged or bonus-blocked account can still claim trophies, but collects nothing, whatever membership it holds, paid or free (Tod, 29 Nov): unlike quests, streaks and referrals, a membership doesn't lift the flag here. Its prizes are not recorded, so they pay in full once its standing clears and it collects them. Bots and accounts on the old trading ban list get no prizes at all.

Freezes go to `users.data.streakForgiveness`. Trophies fill them up to 30 held (`TROPHY_FREEZE_LIMIT`, Tod, 29 Nov), lowest milestone first, under the claim's row lock; the shop's lower limits apply to buying only. A freeze a claim can't fit is recorded as not paid and never pays later. The limit is on what an account holds when it claims: a milestone not yet claimed keeps its freeze (Tod accepts this). The cards preview the trim against today's room, each card on its own. Free membership days keep every benefit.

Member (`starter-membership`) pays seven days of the tier the account pays for. Free days don't count as a paid membership. While free days run, the paid membership waits in the grant's `paused_paid`, and it counts while it has paid time left. With no paid membership the prize stays unpaid and can be collected once there is one.

### Collecting on a milestone claimed earlier

A milestone claimed before prizes existed, or left unpaid by the account's standing, shows Collect. For every trophy but Net Worth, `claim-trophy` then skips the stat check: the stat may have dropped since the claim (a deleted market, a lost referral), and the claim stands. It pays the unpaid prizes of the claimed milestones at or below the one asked for, and never claims or pays an unclaimed one. Net Worth keeps its check of the current snapshot. A milestone not claimed yet keeps the stat check. Raising the threshold of a shipped milestone ID would let old claims collect the new prize, so don't.

### How a prize is paid

`user_trophy_rewards` has one row per prize paid, keyed by user, trophy and milestone. No API path deletes a row, and an admin unclaim keeps it. An admin unclaim of Account Age leaves an older account's automatically held milestones, and the pin while any are held. `2026112801_trophy_prizes.sql` adds what each row paid: mana, freezes, the effective tier, and the membership tier, days, status (`none`, `pending`, `granted` or `skipped`), outcome, grant ID, and the retry count and next retry time. Rows from before it keep null mana and freezes. Their amount is on the transaction in `txn_id`.

`claim-trophy` locks the user's row, inserts the claims, then inserts the reward rows with `on conflict do nothing`. It pays only the rows it inserted, in the same transaction: one `TROPHY_REWARD` transaction for the mana and one update for the freezes. Membership days are written as `pending`. The balance and freeze count are broadcast after commit.

Membership days are granted after commit, outside the transaction and the bet queue, because `grantMembershipDays` takes the user's bet queue slot and its own transaction. Each grant uses source `trophy` and source ID `<trophy>/<milestone>`, so repeating it returns the first grant. The row then records `granted` and the outcome:

| Outcome     | Meaning                                                        |
| ----------- | -------------------------------------------------------------- |
| `started`   | The days are running                                           |
| `banked`    | Saved. They start when the account's current membership allows |
| `capped`    | The 30-day cap left nothing (only grants from before 29 Nov)   |
| `duplicate` | An earlier attempt made the grant, and it has since ended      |

An account's pending rows are granted best tier first. A grant that fails leaves its row `pending` and stops the pass for that account, so the days keep their order. Three paths retry, and all are safe to repeat:

1. Every later claim by the account settles its pending rows before answering.
2. The main scheduler's `settle-trophy-prizes` job runs every two minutes. It takes up to 100 accounts with a pending row that is due, oldest first, and settles all their pending rows. A row is due one minute after it was written. After a failed pass the account waits 2, 4, 8 minutes and so on, up to 6 hours, and each failure is logged as an error. The job asks the API to broadcast a membership it started, as the membership grant job does.
3. The nightly rank job settles the accounts it pays, and any holder with a title prize still pending from an earlier night.

The account is checked again for every pending part, since the grant can come minutes or hours after the prize was judged. The check is `grantMembershipDays`' `precondition`: it runs inside the grant's own transaction, after the wait for the user's queue slot, so nothing can land between the check and the grant. A bot, a deleted account, one in `BANNED_TRADING_USER_IDS`, or one with a ban that stops a claim (posting or trading) has the part recorded as `skipped` and gets no grant. One that has been flagged or bonus-blocked since keeps the part pending: the sweep tries it again with the usual back-off, and grants it once the standing clears (Tod, 29 Nov). A rank title part uses the rank job's rules instead: any ban but a mod alert, and `trophy_rank_exclusions`. `skipped` is final. A grant an earlier attempt already made is still recorded as it is.

`claim-trophy` returns `prize: { mana, freezes, membership: [{ tier, days, grantedDays, outcome }] }` beside `rewardAmount`. `outcome` can also be `pending` (still to be granted) or `skipped` (not granted: days of a paid tier the account doesn't have, or an account that could no longer be paid). `rewarded` lists paid milestones for every account, in `claim-trophy` and `get-user-trophies`.

### Rank title prizes

After `update-trophy-ranks` publishes, it pays each account whose best rank on a ranked trophy has reached Super (top 25) or Mega (top 5) and has no row for that title yet. Mega also pays Super. The same person and exclusion rules as the ranks apply, checked again under the user's row lock, and the same standing rules. An account whose standing leaves the prize empty is not recorded, and a later run pays it once its standing allows.

The rows share `user_trophy_rewards`, with the ranked trophy in `trophy_id` and `rank:super` or `rank:mega` in `milestone_id`. The colon keeps them apart from milestone IDs. Their grants use source `trophy-rank` and source ID `<trophy>/<super|mega>`. `rewarded` leaves them out.

The first run after deploy pays every best rank already recorded. A failure while paying is logged and leaves the ranks published. The next run pays what is still owed.

## Deploy

The existing trophy migrations, live trade counters and completed trade backfill are prerequisites. Run `backend/supabase/migrations/2026112501_user_reactions_comment_likes_idx.sql` (a concurrent index, outside a transaction), then `2026112502_trophy_ladders_v2.sql`. Don't deploy yet: this API revision also reads the tables from the prize migrations below, so run those first, then deploy the API and main scheduler, then web. Held ranks first populate on a successful nightly run.

For prizes, free membership days must be live first: `2026112503_membership_grants.sql` applied and every API instance grant-aware (see `dev-docs/membership-grants.md`). Then:

1. Run `2026112801_trophy_prizes.sql`, then `2026120210_trophy_starter_backfill.sql`. The first adds nullable columns, two check constraints and a small partial index; the second adds the Getting Started launch marker table, which this API reads even before a launch time is set. Both use a five-second lock timeout; rerun one if its lock times out.
2. Deploy the API. Until then the old API keeps working and pays no prizes.
3. Deploy the main scheduler (`settle-trophy-prizes` and the rank title prizes).
4. Merge web. Web deploys on merge, so the API must be live first: the new page asks every account to collect, and an older API would pay nothing.

After the concurrent build, verify the index before continuing.

```sql
select indisvalid from pg_index where indexrelid = 'user_reactions_comment_likes_by_owner'::regclass;
```

If the result is false, run `drop index concurrently user_reactions_comment_likes_by_owner;` outside a transaction, rerun `2026112501` and verify again.

### Getting Started launch

1. The marker table (`2026120210_trophy_starter_backfill.sql`) is already in from the prize rollout above. (Dev ran the same SQL as `2026112901_trophy_starter_backfill.sql`; it was renumbered because a sports migration on main has the same number.)
2. Set `STARTER_TROPHIES_START_TIME` for the environment in `common/src/trophies.ts` and deploy the API before that instant. Deploy web with the same value. Production currently has no launch time and dev uses 1 November 2026 at 00:00 UTC. At launch, new accounts can claim immediately. Older accounts see no starter stats and starter claims return HTTP 409 until their backfill transaction commits. Lifetime trophies stay available.
3. Either point `TROPHY_STARTER_LAUNCH_DATABASE_URL` at a read-only, point-in-time copy of this environment's database at the launch instant (kept unchanged across retries; the script refuses a copy whose newest account is after launch or more than an hour before it), or pass `--live`. Mutable values such as follows, push tokens and order fills can't be reconstructed from their current rows, so only a copy keeps the boundary exact. With `--live`, what an older account does between launch and its turn counts as done before launch and pays nothing, and a mutable stat changed in that window (unfollowing a topic, removing a push token) can be collected later, within the bounds in the next paragraph but one. The script does accounts that bet in the last 30 days first, then everyone, with 8 workers, to keep that window short (prod: about 209k accounts). Run it right at launch.
4. Select the live destination with Firebase and set `NEXT_PUBLIC_FIREBASE_ENV` to its environment (`DEV` or `PROD`). Preview with `yarn --cwd=backend/scripts ts-node trophies-launch-starter-backfill.ts`, then run `yarn --cwd=backend/scripts ts-node trophies-launch-starter-backfill.ts --apply`.

The script refuses a source connection that row security filters on any table the starter stats read (`assertStarterStatsReadable`). Such a reader would see no views, record nothing, and still mark the account done. Use the table owner or a role with `bypassrls`.

Stay in the Loop, Member and Markets Viewed read private stats (push, paid membership, market views), so the backfill records only their zero-prize receipt, not a public claim: the owner can still claim the badge, for no prize. The script pages by user ID, processing three accounts concurrently with a launch copy, eight with `--live`. While an account waits for its turn, the push modal can still mention Stay in the Loop, and a tab loaded before its turn shows Getting Started only after a refresh. For each pre-launch account it locks the live user row, reads the same starter stats from the launch copy, and writes the historical claims, zero-prize receipts and processed marker in one destination transaction. Existing payments keep their original values. Accounts with no reached milestones also get a marker. A restart uses the same launch copy and skips committed markers. The summary counts processed accounts and newly recorded zero-prize milestones by trophy.

The backfill sees each stat as it stood at launch, from a launch copy too. A stat reached and then undone before launch gets no receipt, so reaching it again after launch pays its prize once: a topic unfollowed (Pick Your Topics, M25), a push token removed by an account that never had the old bonus (Stay in the Loop, M500 and a freeze), the qualifying market unlisted or made private (First Question, M100), a winning market unresolved (Called It M100, Hot Hand M150), or a referred friend banned before launch and cleared after (Bring a Friend, 3 days of Plus). Each pays at most once per account.

Account Age needs no backfill: the milestones reached before launch are computed from the signup date. Whether one pays is fixed by its anniversary, not by when it is claimed (`getNoPrizeMilestones`), so a claim that crosses an anniversary can't pay for it, and before a launch time is set no Account Age milestone pays an account.

Dev ran the backfill with `--live` on 2 December: all 1,277 dev accounts from before 1 November have their marker.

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
