# What predicts another visit?

**38.1%** of 2,827 new accounts bought in the first hour. **58.6%** made
no purchase in seven days. Of the 1,076 first-hour buyers, 117 (10.9%)
bought during hours 24–48 and 209 (19.4%) during hours 24–168.
Another 59 made their first purchase in hours 1–24 and 35 in hours 24–168.
Buyers returning after day one total 230/2,827 (8.1%) among all signups.
The 35 late starters are activation, not repeat purchases.

## How to reproduce

Read-only production aggregates. Non-bot users created Nov 8 through Dec 7
2026 UTC, inclusive. Use the users.created_time index, then a lateral lookup
on contract_bets by user_id and created_time from signup inclusive until
168 hours exclusive. Require positive amount and shares, exclude API and
redemption rows. Use the first row by created_time, bet_id to join contracts by
ID. Count distinct contract IDs in the first hour. Each account counts once
within a row. Day two is a subset of days 2–7. Row creation is a proxy for a
buy. A limit order can fill later and a split order can produce multiple rows.
A repeat measures trading, not simply visiting.

| First hour               | Accounts | Day 2 |    Days 2–7 |
| ------------------------ | -------: | ----: | ----------: |
| One buy row              |      522 |    22 |   45 (8.6%) |
| Several rows, one market |      131 |    18 |  27 (20.6%) |
| Several markets          |      423 |    77 | 137 (32.4%) |

First-market comparisons within those 1,076 accounts overlap by dimension.

| First market                     | Bought again on days 2–7 |
| -------------------------------- | -----------------------: |
| Binary                           |           95/509 (18.7%) |
| Multiple choice                  |          111/548 (20.3%) |
| Closes within 24 hours of signup |           44/238 (18.5%) |
| Closes in 1–7 days               |           45/241 (18.7%) |
| Later or no close                |          120/597 (20.1%) |
| Actually resolved by 24 hours    |           36/211 (17.1%) |
| Resolved in 1–7 days             |           51/216 (23.6%) |
| Later or unresolved              |          122/649 (18.8%) |

Closing dates can be edited. Resolution time uses future information.
Question type, initial interest and traffic source all confound the comparison.
There is no strong case for requiring near-term resolution.

## What we can see by device

Limited event join for Dec 5–7 UTC (243 signups), first 24 hours. A longer
event query hit the time budget and was abandoned. 177 had both welcome
landing and completion, 7 landing only, 3 completion only, and 56 neither.
Missing events could be missing tracking. 13 of those 56 still bought in an hour.
Among accounts with both events, web had 43/104 first-hour buyers and 13/104
repeaters, native had 25/73 and 4/73. Too small for a platform decision.
Historical isNative identifies the store app. It cannot separate mobile web.
Capture viewport below 640px vs wider alongside isNative at landing and
completion going forward. Width is a layout measure, not a device identifier.

## Ranked experiments

1. Reach unserved signups and preserve the purchase they came for. Highest
   expected effect on first-hour activation. Test the inline A versus real-site
   B path on every eligible page. A first-screen skip counts under the original
   assignment even though the tips are B. Compare all assigned accounts, also
   report exposure, skip, crossover and signed-out resume success separately.
2. Show one related question on Home after a first public mana buy. Highest
   potential for broader participation given the 8.6% vs 32.4% association.
   SECOND_QUESTION_ENABLED gates this for the first 24 hours only. Omit when
   multiple markets are known, ten rows leave uncertainty or no eligible match
   exists. Use the existing topic recommender. Never open a ticket automatically.
3. FIRST_WEEK_RECAP_ENABLED shows a returner their early public prediction
   on Home through day seven. Show Yes at purchase vs now, closure or resolution.
   Potentially improves repeat trading among visitors. It cannot bring absent
   users back unaided. Both Home cards dismiss per account and browser, including
   on opening. No push, payout, trade, or follow. Track shown/opened/dismissed
   by mode. Suppress for blocked markets and during Welcome.
4. Defer deadline sorting, more topic questions, automatic subscriptions,
   and outbound reminders. The timing data is weak, 42% previously picked
   no topics, and an unsolicited message has consent and fatigue costs.

Keep production off. Randomize only by stable account assignment if approved.
Test the Home flags independently of guide choice and the market-page prompt
experiment. Compare first-hour buyers and repeat buyers at 24–168 hours
per signup after full follow-up. Track two-market breadth as a secondary
measure, and watch dismissal, failed trades, initial load and referral spend.
No additional incentive budget.
