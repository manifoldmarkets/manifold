# Converting multiple choice markets to cpmm-multi-2

`backend/scripts/convert-mc-to-cpmm-multi-2.ts` converts open `cpmm-multi-1`
multiple choice markets to `cpmm-multi-2` (see `cpmm-multi-2.md`), from an
allowlist, in waves. It is a dry run unless given `--apply`. There is no way
back: nothing converts a market to `cpmm-multi-1`.

## What converting does

It writes `mechanism: 'cpmm-multi-2'` to the market's data
(`CPMM_MULTI_2_CONVERSION_UPDATE` in `common/src/contract.ts`, the same write a
user's liquidity add makes when `CPMM_MULTI_2_CONVERSION_ENABLED` is on), and
the `contract_populate_cols` trigger copies it to `contracts.mechanism`.
Nothing else: no pool, `p`, probability, share, balance or pending liquidity
changes. A `cpmm-multi-1` answer is priced at `p = 0.5`, and every answer of a
market this takes holds `answers.p = 0.5`, so at that moment both mechanisms
give the market the same prices and every outcome the same payouts.

What the market does next is `cpmm-multi-2`'s, as on every new multiple choice
market:

- liquidity (the drizzle, adds) goes in without loss and floats each answer's
  `p`; liquidity can be added to a single answer;
- on a linked market, liquidity is kept in LP shares: an add is its
  provider's own pending liquidity until the drizzle puts it in, and is
  issued shares at what the pools are worth then (on `cpmm-multi-1` every
  provision counts at its amount);
- on a linked market, the creator can withdraw liquidity, which pays every
  provider back their part (`cpmm-multi-1` allows no withdrawal), and the
  sports kickoff job can take liquidity out of a game it made
  (`kickoff_candidate` below);
- an added answer splits Other the `cpmm-multi-2` way;
- buying several answers at once on a linked market (`multi-bet`, API only)
  is refused with a 400;
- a trade or multi-sell that would leave the answers more than 1e-6 from
  summing to one is refused with a 403;
- undoing a resolution restores probabilities from the pools rather than from
  the last bets;
- duplicating the market copies its current odds, linked or independent
  (below), when no answer is resolved and the page has loaded every answer
  (`getCopiedAnswerProbs`).

Single-answer buys, sales and limit-order fills price the same while the
pools, `p`s, orders and balances are what they would have been unconverted.
New liquidity is where they part first. To hold an answer's price,
`cpmm-multi-1` can throw part of a deposit away as it puts it in the pools
(none on a pool at 50%); `cpmm-multi-2` never does, and on a linked market it
also keeps LP shares and deploys a new provider's deposit on
its own schedule. So after an add the pools (and so fills and provider
payouts) can differ from `cpmm-multi-1`'s while every `p` is still 0.5. That
is the point of converting. The conversion itself moves no mana.

Per market, in one transaction begun at READ COMMITTED whatever the session's
default (`backend/shared/src/cpmm-multi-2-conversion/convert.ts`):

1. Lock the market's row (waiting up to 10 s), as bets do. A bet, sale, limit
   order or new answer in flight finishes first; one that starts after waits,
   then runs again on `cpmm-multi-2`.
2. Lock its answers' rows without waiting (`for update nowait`). Whatever
   holds one (a resolution, a drizzle, a per-answer drizzle) may be waiting for
   the market's row, so the conversion gives way at once, rolls back, and is
   tried twice more; a market still held is reported `BUSY`. So it can't
   deadlock a manual resolution. (Once #4392 is merged, the market drizzle
   takes the market's row first and the answers' rows after, as the
   conversion does.)
3. Re-check every screen on the locked rows, at the database's clock, counting
   resting limit orders and liquidity provisions only now.
4. Write the mechanism, read both rows back, and roll back unless every pool,
   probability, payout in each outcome and the pending liquidity are
   identical and nothing else on either row changed.
5. Insert an `audit_events` row (`name = 'convert to cpmm-multi-2'`,
   `user_id` = the operator, `data.runner` = the OS user and host the script
   ran from) holding the market as it was.
6. Last, check the market is still open by the database's clock, and roll back
   (reported refused, `closed`) if it closed meanwhile.

After it commits, the script asks for the market's page to be rebuilt
(production only; the request isn't checked beyond being sent). It also
broadcasts the new mechanism, but a script run from a laptop reaches no
websocket server, so a page that was open across the conversion keeps the old
mechanism until it is reloaded: it previews trades with `cpmm-multi-1` math
and hides single-answer liquidity, while the server prices trades as
`cpmm-multi-2`. The two agree until a `p` moves. A page opened afterwards
reads the market fresh.

## Wave 1 screens

A market converts only if all of these hold (each refusal has a code in the
report, `CONVERSION_REFUSALS` in `screens.ts`):

- open: not deleted, not resolved, not closed; MANA, with no sweepstakes twin
  (any `siblingContractId`, an empty one too); `MULTIPLE_CHOICE` (numeric,
  date and multi-numeric never convert); `cpmm-multi-1`, the same in the
  column and the data; `shouldAnswersSumToOne` a JSON boolean, or unset
  (`sums_to_one_not_boolean`: a string "false" reads as false in SQL and as
  true in the app, so the market would be screened as one kind and trade as
  the other); `data.deleted` a JSON boolean or unset, `isResolved` a JSON
  boolean, null or unset (either held as a string counts as deleted or
  resolved, as the app reads it);
- answers sum to one (`shouldAnswersSumToOne`), 2 answers or more, none
  resolved; the market's data has its `answers` array (getContract only gives
  the handlers the answers then), every id in it a JSON string naming a live
  answer; exactly one Other where answers can be added (an unset or empty
  `addAnswersMode` counts as disabled, as answer creation reads it);
- every pool side a positive finite number no deeper than 1e7, every `p`
  exactly 0.5 as a double, every answer within 0.0001%-99.9999%
  (`CONVERSION_MIN_ANSWER_PROB`, 1e-6), the probabilities summing to one
  within 1e-6, every stored probability between 0 and 1
  (`stored_prob_out_of_range`) and within 1e-6 of its pool's. The depth bound: below 2^24 (16,777,216) a double's
  spacing is at most 2^(23-52) = 2^-29, about 1.9e-9, so even Ṁ0.01 added to
  a side changes it by Ṁ0.01 to within 1e-9 of a mana; at 2^51 the spacing
  is 0.5, and a Ṁ0.24 drizzle leaves the side as it was;
- `subsidyPool` on record, finite and not negative (before #4414, a market
  whose data lacked it paid its liquidity providers nothing when it resolved
  to an answer, though cancelling it still refunded them in full; resolution
  now reads it as none pending, and the waves still leave such markets out:
  2 of the 3,317 unresolved sum-to-one `cpmm-multi-1` markets on dev), and
  none of it pending below Ṁ0.01 (dust the drizzle can't add soundly; it
  never picks up 1e-7 or less); no answer with pending liquidity of its own,
  and none whose `subsidy_pool` or `total_liquidity` is null (kept out as
  unusual data: per-answer adds now count a null as 0);
- liquidity provisions on record whose shares of the pools are finite and add
  up to the whole; every payout, pending amounts included, a finite number;
  and in every outcome, resolution's own `getMultiLiquidityPoolPayouts`, run
  on the market's real provisions, pays them in all no more than Ṁ0.01 less
  than the pools and pending liquidity hold. What they hold is added up from the
  answers' rows, not by that function, so a payout that left something out
  can't agree with itself. Since #4415 it pays every provider's
  share, however small, so each payout is linear in the resolution's
  weights: a split leaves no more unpaid than its worst single winner, which
  is what is checked. (Before, it paid no provider due under Ṁ0.001, and this
  screen refused a market split among many tiny providers.);
- no limit order neither filled nor cancelled (an expired one counts until the
  scheduler cancels it, so the market stays out until then). Wave 2 drops
  this screen alone: see below;
- `cpmm-multi-2` can take liquidity: an answer within 1%-99%, and the drizzle's
  add (`addCpmmMultiLiquidityAnswersSumToOneV2`) of what is pending, of Ṁ1 and
  of Ṁ1,000 holds every price to 1e-9 and raises the pools' payout in every
  outcome by the amount, to a millionth of it.

### Any number of answers, and the price bound

There is no upper limit on answers. A simulation on 98 sample production
markets, up to 900 answers (the largest open market), ran the same trades on
each market as it is and converted: every trade took as long on both. The
conversion's own checks are the slow part of a big market. At 900 answers they
take about 2 s, nearly all of it resolution's payout function
(`getMultiLiquidityPoolPayouts`) run once for each possible winner. A real run
does that twice under the market's lock, before and after the write, so bets on
that market wait about 4 s, as they wait for one another. At 300 answers it is
about 0.2 s each time.

The bound on each answer's price is 1e-6. While every `p` is 0.5, a converted
market prices trades as before but still refuses one that would leave the
answers more than 1e-6 from summing to one (403). In the simulation, only big
buys of answers below about 2.4e-7 hit that, so 1e-6 leaves a margin of 4. The
bound stays at 1e-6: the fix that would have re-solved such trades by the
mechanism (#4450) is shelved.

## Wave 2: markets with resting limit orders

`--allow-resting-orders` drops the one screen above about limit orders, and
nothing else: a market with orders neither filled nor cancelled converts if
it passes every other wave 1 screen. In the eligibility query, set
`with_resting_orders` to true to list them; its `resting_orders` column
counts each market's orders. The audit event records the count and
`allowRestingOrders`.

Why the orders need nothing done to them:

- Converting changes no pool, no `p` and no probability (every answer it
  takes holds `p = 0.5`), and writes nothing to `contract_bets`.
- Nothing about an order belongs to the mechanism. A limit order is a bet row
  with its answer, outcome, `limitProb`, `orderAmount`, fills, expiry and
  maker. Both mechanisms read those fields the same way.
- A single-answer buy or sale on a market whose answers sum to one fills
  orders through the arbitrage in `calculate-cpmm-arbitrage.ts`
  (`calculateCpmmMultiArbitrageBet` for buys, `calculateCpmmMultiArbitrageSellYes`
  and `calculateCpmmMultiArbitrageSellNo` for sales) and `computeFills`. That
  includes the arbitrage legs on the other answers, and orders cancelled
  because their maker can't pay (#4274). None of them is given the
  mechanism. Every branch in them that a new market behaves differently on
  asks whether some answer's `p` is off 0.5 (`hasGeneralP`). So given the
  same pools, orders and balances, a converted market fills an order placed
  before the conversion with exactly the amounts, shares and maker balances
  `cpmm-multi-1` would have. That lasts while the pools, orders and balances
  stay what they would have been unconverted: until the first `p` moves off
  0.5, an answer is added the `cpmm-multi-2` way, or new liquidity is
  deployed. On a linked market `cpmm-multi-2` keeps LP shares and deploys a
  new provider's deposit on its own schedule (`common/src/liquidity-units.ts`),
  so after an add the pools can differ from `cpmm-multi-1`'s while every `p`
  is still 0.5, and so can fills and provider payouts. To hold a price,
  `cpmm-multi-1` can throw part of a deposit away as it puts it in (none on a
  pool at 50%); `cpmm-multi-2` never does. From
  then on the market fills orders as every new multiple choice market fills
  its own.
- What does read the mechanism only refuses trades, as on any `cpmm-multi-2`
  market: a trade that drains a pool side, a single-answer trade or
  multi-sell more than 1e-6 from summing to one, and a basket buy of two or
  more answers (`multi-bet`). A refused trade fills nothing, and an order
  holds no mana until it fills, so nothing is stuck: the order waits for a
  trade that passes. The trade panel's "To win" box (the amount that buys a
  number of shares, `calculateCpmmAmountToBuyShares`) takes the same walk
  through the fills on a market whose answers are all at `p = 0.5`, whichever
  the mechanism. It used to give `cpmm-multi-2` a search that starts at the
  pool's price, which overpriced shares that an order resting below that
  price (a crossed book) sells cheaper. Either way it follows only the chosen
  answer's book, not the other answers a linked market's trade also fills
  through, as it always has.
- Writing a fill (the maker's debit, positions, redemptions: `updateMakers`
  and `redeemShares`, and the bet rows) asks only whether the market is a
  multiple choice one (`isMultiCpmm`), never which mechanism. The tests
  compare the fills computed before and after converting; the writes take
  those as they are.
- Adding an answer, where the market allows it, goes the `cpmm-multi-2` way,
  and that treats orders differently. `cpmm-multi-1` buys NO across the
  answers to make room for the new one, which fills listed answers' YES orders
  that price passes. `cpmm-multi-2` takes the new answer's price out of Other
  while Other can spare it, so listed answers keep their prices and their
  orders; where it does lower a listed answer's price, it cancels the YES
  orders the new price has passed instead of filling them. Both cancel
  Other's orders. No mana moves either way that the maker didn't agree to,
  but an order that the answer would have filled before is cancelled or
  left waiting. The eligibility query's `add_answers_mode` and `has_other`
  columns show which markets take new answers, to hold them back if wanted.
- Expiry (`expireLimitOrders`), cancelling and the order book read orders by
  market, whatever the mechanism.
- Bets and sales read the market's orders while preparing, then lock the
  market's row and read them again to execute
  (`lockContractAndGetBetData`); the conversion holds that lock until it
  commits. A trade that waited for it executes on the market as
  `cpmm-multi-2` and fills the same orders the same way. A multi-bet (two or
  more answers, API only) takes the same lock, and one that waited is then
  refused with a 400, as on every `cpmm-multi-2` market. `multi-sell` takes
  the same lock before it reads anything (#4467), so one that waited reads the
  market as `cpmm-multi-2`. Cancelling and expiry don't take the market's lock either. The conversion
  reads the orders' `is_filled` and `is_cancelled`, to count them, and writes
  no order. So the audit event's `restingOrders` is the count when the market
  was screened: an order cancelled or expired after that, before the commit,
  still counts.

## Wave 3: markets whose answers don't sum to one

`--independent` converts markets whose answers are independent (each its own
yes/no market, `shouldAnswersSumToOne` false or unset), and only those. A run
without it refuses them (`not_sum_to_one`), and a run with it refuses linked
markets (`sums_to_one`). The audit event records `kind: 'independent'`. List
the candidates with `backend/scripts/convert-mc-to-cpmm-multi-2-eligible-independent.sql`.

On an independent market with every `p` at 0.5, trades, limit-order fills and
resolution run the same code on both mechanisms:

- a buy prices and fills on the answer's own pool at `answerP`, which is 0.5
  either way (`getNewMultiCpmmBetInfo`);
- resolution of an answer YES, NO, to a probability or N/A goes through
  `getIndependentMultiFixedPayouts`, chosen by `isMultiCpmm` and
  `shouldAnswersSumToOne`, never by the mechanism. Each answer pays out its own
  pool, its own pending liquidity, and its share of the market's pending
  liquidity, split evenly among the answers still open.

So wave 3 takes what wave 1 refuses for linked markets: resolved answers,
answers with pending liquidity of their own, resting limit orders, and answers
at any price.

### Wave 3 screens

The market must pass wave 1's checks on the market itself (open, MANA, no
twin, multiple choice, `cpmm-multi-1`, the answers cache). Then all of these
must hold, and each refusal has a code:

- not summing to one, and no `specialLiquidityPerAnswer` (`special_liquidity`);
- 2 answers or more and at least one open (`no_open_answer`); no Other answer
  (`other_answer_present`); no null answer balances;
- every answer's resolution and resolution time both set or both unset (set
  meaning not null, the epoch included), no resolution time at the epoch, and
  no resolution the empty string (`answer_resolution_inconsistent`): payouts
  count an answer open by its resolution, the settlement of the market's
  pending liquidity by its resolution time, and the drizzle and whole-market
  adds by a null resolution, so a row where they disagree could be paid the
  market's pending liquidity twice (settlement reads a time of 0 as unset);
- `subsidyPool` on record, between 0 and 1e7; no answer's own pending
  liquidity negative, and no open answer's above 1e7;
- every answer's pool, open or resolved, at least 1e-300 a side
  (`CONVERSION_MIN_POOL_SIDE`, `pool_not_positive`): unresolving prices an
  answer from its pool, and fails on one of nothing; below 1e-300 a double
  loses precision. An open answer no deeper than 1e7 a side; a resolved one
  no deeper than 1e9 (`LIQUIDITY_MAGNITUDE_LIMIT`), past which the market
  drizzle holds the market's pending liquidity, on either mechanism. Every
  `p` exactly 0.5; every open answer's stored probability between 0 and 1
  (resolution to MKT pays at it) and within 1e-6 of its pool's;
- every payout a finite number, with no answer's price changed by converting;
- the liquidity checks, all sound:

  - added to the whole market (`addCpmmMultiLiquidityToAnswersIndependentlyV2`)
    when an open answer is within 1%-99%: what is pending, Ṁ1 and Ṁ1,000;
  - added answer by answer, as the drizzle adds each answer's own pending
    (`addCpmmLiquidity` where `isDeepenableProb`): Ṁ1 to each, Ṁ1,000 to each,
    and each answer's own pending liquidity.

  What each answer must do is decided from its price, not from what the add
  returns: an answer within 1%-99% must take its share into its pool, keep
  its price to 1e-9, and each side must rise by the share, to a millionth
  (and by more than half of it: a share smaller than the side's rounding
  fails). An answer outside the band must keep its pool as it was and hold
  its share as pending. In all, what went in must equal the amount, with
  pending amounts counted on both sides. No pending amount the drizzle
  wouldn't move (under 1e-7) is tried; 1e-7 itself is, as the drizzle's query
  compares exact decimals and selects some a double reads as 1e-7.

  These check the arithmetic of an add made now. They don't say when the
  drizzle makes it: on both mechanisms it waits while prices haven't settled
  (`getDrizzleLossWaitReason`), estimating the loss of the add that mechanism
  would make. The two adds differ off 1%-99% (`cpmm-multi-2` holds the share
  as pending), so a tick one mechanism makes the other may hold.
  The drizzle's partial ticks round the same way on both mechanisms.

Reported, not refused (`~` lines in the output, `notes` in the report and on
the audit event):

- `resting_orders`: the orders fill the same before and after;
- `no_liquidity_providers`: resolution pays the pools to no one, as it would
  have before;
- `providers_underpaid`: resolution drops payouts under Ṁ0.001 until #4448 is
  deployed, on both mechanisms alike. Checked for YES, NO and any probability
  between: the detail is a bound (`independentShortfallBound`), not the exact
  worst case;
- `no_answer_takes_liquidity`: no open answer is within 1%-99%, so the
  market's pending liquidity waits, as the detail says, until one is, or until
  resolution pays it out.

There is no price bound. An answer near 0% or 100% trades as before. Liquidity
added to it waits as pending until it is back within 1%-99%.

The snapshot behind "unchanged" holds, for each open answer, what its pool pays
if it resolves YES and if NO, with and without the pending liquidity, and what
the providers are paid for YES, NO and a probability (the answer's stored
probability, which resolution uses unless given another). Not N/A: a
cancelled answer refunds its traders first, out of the same pool, so what its
providers get back depends on every position, which the snapshot doesn't
read (converting changes none). The conversion rolls back unless every one is
identical after the write. The tests check N/A on real positions.

### What users see change on a converted independent market

- An add-liquidity button on each answer.
- Liquidity goes in without loss. On `cpmm-multi-1`, an add to an answer at
  probability q lost A·|1−2q| of the amount A to the fixed `p = 0.5` merge.
  Now it deepens the pool and floats the answer's `p`. An answer outside
  1%-99% keeps its share pending until it is back in the band, or until
  resolution pays it out.
- An add to one answer counts at its amount beside the answer's earlier
  provisions, from the moment it is made, as whole-market adds already do:
  an independent market keeps no LP shares. Say the creator's Ṁ75 opened an
  answer whose pool is now 50 YES and 200 NO (80%). A Ṁ75 add makes it 125
  and 275, split evenly: Ṁ62.50 each if YES (the creator was due Ṁ50),
  Ṁ137.50 each if NO (the creator was due Ṁ200). At 80% that moves Ṁ2.50 of
  expected value from the creator to the adder.
- Undoing a resolution restores an answer's probability from its pool, not
  from its last bet.
- A trade that would drain a pool side gets a 403 instead of a 500.
- Duplicating the market copies the current odds, fitted into the range bets
  trade in, when no answer is resolved, the market records
  `shouldAnswersSumToOne` as false (one that leaves it unset copies none, as
  before) and the page has loaded every answer.
- The "To win" box is unchanged while the answer's `p` is 0.5.

A bet on several answers at once (`multi-bet`, API only) gets a 400 on both
mechanisms.

## Before any production wave

- PR #4124 (cpmm-multi-2 follow-ups: solver band, Newton fallback, added-answer
  floor) is merged, and the API and the main scheduler (which runs the
  drizzle) run a revision that includes it. Both images are tagged
  `<time>-<short git sha>` by their deploy scripts.
  - API: `gcloud compute instance-groups managed list --project mantic-markets --format="value(name,instanceTemplate.basename())"`
    gives each group's template (ending in the sha), and
    `gcloud compute instance-groups managed list-instances <group> --project mantic-markets --zone us-east4-a`
    should show every instance on that template with no action pending.
  - Main scheduler (a VM, not a group):
    `gcloud compute instances describe scheduler --project mantic-markets --zone us-east4-a --format="value(metadata.items.filter(\"key='container-image'\").extract(value))"`
    gives the image it boots. The deploy restarts the VM after setting it;
    `gcloud compute instances tail-serial-port-output scheduler --project mantic-markets --zone us-east4-a`
    shows the container starting.
- Every live API and scheduler revision includes #4102 (176e9942f), which reads
  `cpmm-multi-2`, and nobody will roll back past it. Code from before it can't
  price a converted market.
- `CPMM_MULTI_2_CONVERSION_ENABLED` stays `false`. This script is the only way
  markets convert.
- The API runs a revision with the add-liquidity fix that came with wave 3
  (`backend/api/src/add-liquidity.ts` reads the market again under its lock).
  Before it, an add that read a linked market before a conversion and waited
  behind it recorded its deposit at its amount, beside rows that keep LP
  shares: the other providers' share of the pools moved to it. Waves 1 and 2
  were exposed to this; deploy the fix before any further linked wave.
- Run from a clean checkout of `main` that includes this tool (for example a
  detached worktree at `origin/main`), never a dirty one.
- Do a dev wave first, end to end, and look at a few converted markets on the
  dev site.

## Commands

1. List the candidates. Run
   `backend/scripts/convert-mc-to-cpmm-multi-2-eligible.sql` read-only
   (Supabase SQL editor, or psql in a read-only transaction). On dev it took
   about 0.4 s and listed 224 of the 245 open sum-to-one `cpmm-multi-1` markets:
   it reads contracts by outcome type, close and resolution time, then each
   candidate's answers, limit orders and liquidity provisions by market. Its
   bounds are a hair wider than the script's, so it may list a market the
   script refuses, never the other way round. Copy the `id` column, quietest
   markets first, into an allowlist file, one id a line. Keys can also be
   separated by commas or spaces; a key that starts with `#` starts a comment
   to the end of the line (`first,#hold,second` lists only `first`). Slugs and
   bare market URLs work too. Start with a short list, e.g. the first 10.
   For wave 3, use `convert-mc-to-cpmm-multi-2-eligible-independent.sql`
   instead. Its columns count each market's resolved answers, answers with
   pending liquidity, answers outside 1%-99%, resting orders and providers.

2. Dry run (locks and writes nothing):

   ```shell
   cd backend/scripts
   firebase use prod
   npx ts-node convert-mc-to-cpmm-multi-2.ts wave-1.txt
   ```

   It prints the database it is connected to, then for every market
   `WOULD CONVERT` or `REFUSED` with its reasons, its answers' pools, `p` and
   probabilities before and after, what the pools pay if each answer wins, and
   the liquidity checks. The JSON report's path is printed at the end
   (`--out <path>` to choose it).

3. Apply, stopping at the first unexpected failure:

   ```shell
   npx ts-node convert-mc-to-cpmm-multi-2.ts wave-1.txt --apply --env prod --operator <your admin user id> --limit 10 --stop-on-error
   ```

   For wave 3, add `--independent` to both the dry run and the real run.

   `--env` must name the database the script is connected to, worked out from
   the connection, not the Firebase project. `local` is only for a rehearsal
   database on this machine, and the address doesn't prove that (a loopback
   port can be a tunnel to prod): it takes `LOCAL_ONLY`, `SUPABASE_HOST`
   127.0.0.1, localhost or ::1, and the database saying so itself, with
   `comment on database postgres is 'manifold local rehearsal'` run on it.
   Dev's and prod's databases keep Postgres's default comment. Anything else is
   named for what it is, and a real run is refused. `--operator` must be an
   admin who exists there. It is the attribution
   you give: the script records it, and where it ran, but anyone holding the
   database credentials can run it, so who may convert is decided by who holds
   them. `--limit N` takes the first N listed markets. Running the same list
   again is safe: converted markets report `ALREADY cpmm-multi-2`, and busy
   ones are tried again.

   A key that could name two markets (an id that is also another market's
   slug, or a slug two markets share, in a URL too, whatever creator it names)
   is `AMBIGUOUS`: only an id tells them apart. A URL counts only as exactly a
   market's own page, `https://manifold.markets/<creator>/<slug>` (dev's site
   for dev), with no query, fragment, trailing slash or other path, whose
   creator made the market; a post or any other page of the site (a first part
   such as `post` or `embed`, or a user's `calibration` page), another site
   or another user's name is `NOT A MARKET`. A key naming no market is
   `NOT FOUND`. Any of these is reported on a dry run, stops a real run before
   anything converts, and makes the exit code non-zero; fix the list (by id
   where in doubt) and run it again. The exit code is non-zero too if any
   market failed unexpectedly.

## Reading the report

- `counts`: converted (or, on a dry run, eligible), refused, already
  converted, busy, not found, ambiguous, invalid, and `error` (failed
  unexpectedly: rolled back, market as it was).
- `printFailures`: lines the terminal didn't take. Printing never stops the
  run, and the JSON report holds everything regardless.
- Every converted market prints "unchanged: every pool, probability, payout
  and the pending liquidity are identical before and after". The check runs
  inside the transaction; a market where anything else changed is rolled back
  and reported as an `error`, never converted.
- `refusalCounts`: why markets were refused. A refusal is not a failure;
  `resting_orders` is the usual one in wave 1, and the market can go in wave
  2 (`--allow-resting-orders`).
- `noteCounts`: what the run reports about markets it didn't refuse (wave 3's
  notes, and `kickoff_candidate` on a linked market the sports kickoff
  withdrawal job selects once converted, by the same test as its own query,
  `findKickoffMarketsInScope`: the job can then take liquidity out of it at
  kickoff). A note is not a refusal.
- `busy`: something held the market three times running. Nothing was
  written; run the list again later.
- `announcement.error` means the request to rebuild the market's page wasn't
  sent (on production, usually a missing `API_SECRET`). The market is still
  converted, with its audit event; the page is rebuilt on its next trade.
- Keep the JSON file with the wave's notes. `audit_events` has the same per
  market (`select * from audit_events where name = 'convert to cpmm-multi-2'`).

## Stop the wave if

- any market reports `error` (`--stop-on-error` stops there; look at the
  message and investigate before running more);
- a dry run shows markets passing that you didn't expect, or the allowlist
  resolves to markets you didn't mean (check the slugs it prints);
- after a wave: the scheduler logs `drizzleMarket failed` for a converted
  market, bets on converted markets fail with 403s about summing to one, or
  users report prices moving without trades.

## If a converted market misbehaves

There is no reverse. To contain it:

1. Keep the evidence first: save the market's row, its answers' rows, its
   `contract_liquidity` rows and its `audit_events` row as they are now
   (`select ... where contract_id = '<id>'`), before anything else changes
   them.
2. Close trading on it (an admin sets its close time to now). That stops
   trades and liquidity adds; the pools and positions stay as they are.
3. Closing doesn't stop the drizzle, which still moves the market's pending
   liquidity into its pools, and each answer's own. To stop that, pause the
   `drizzle-liquidity` job on the main scheduler's job page (basic auth as
   `admin`; `POST /jobs/drizzle-liquidity/pause`). It pauses the drizzle for
   every market until it is resumed, or until the scheduler restarts (a deploy
   included), so resume it once the market is dealt with.

Then:

- Fix the `cpmm-multi-2` code path. Converted markets run the same code as
  every new multiple choice market, so a fault there isn't specific to them.
- Resolve it, or resolve it N/A, as with any market: payouts read the pools
  and shares, which converting didn't touch.

Don't set the mechanism back by hand. Even with every `p` still at 0.5, a
user can have added liquidity to a single answer since the conversion, which
`cpmm-multi-1`'s drizzle would add with its lossy fixed-`p` merge, and
positions and orders placed since were priced as `cpmm-multi-2`.

## How it was tested

- `backend/shared/src/cpmm-multi-2-conversion/*.test.ts` (in CI): every
  screen; the conversion, its idempotence, its audit row and its rollback when
  anything but the mechanism changes, against PGlite with the real contracts
  trigger; the order the locks are taken in, NOWAIT on the answers and the
  busy result, READ COMMITTED under a REPEATABLE READ session default, and a
  market that closes while the conversion waits or after it is screened; the
  allowlist, URLs, ambiguous keys, the environment and operator checks, and
  the report when printing or the page cache fails; and the eligibility
  query, run on the same rows, listing every market the screens pass.
  Wave 3 adds: each independent screen, on its own and against the rows;
  an independent market with a resolved answer, pending liquidity, resting
  orders and an answer under 1% converting with nothing but its mechanism
  changed; the same payouts before and after for YES, NO, a probability and
  N/A on every open answer, with traders and providers paid; the same fills
  of resting orders; a rerun that does nothing; a busy market; the liquidity
  checks with each add replaced by a broken one (a side short, an answer's
  pending amount halved, a pool moved that should have waited, an add that
  never deploys), each of which is refused, and a share that rounds away on
  a deep pool; the shortfall bound against resolution's own payouts at
  probabilities from 0 to 1; the kickoff note against the kickoff job's own
  query on converted markets; and the independent eligibility query against
  the screens, amounts too small for a double included.
- `backend/api/src/add-liquidity-independent.test.ts` (run by hand: CI
  doesn't run the API's tests): an add that first read a market as
  `cpmm-multi-1` and finds it converted once it holds the lock is recorded
  as its provider's own pending liquidity.
- Against a real PostgreSQL with the repo's schema (outside CI): the
  conversion waits for a transaction holding the market and is refused for
  the limit order it placed; a bet waiting behind the conversion then trades
  on `cpmm-multi-2`; a drizzle that read the market before it converted runs
  again and adds the lossless way; a transaction holding the answers and
  waiting for the market (as resolution does) makes the conversion give way,
  with no deadlock; races of the conversion against real bets, limit orders
  and liquidity adds; the script's command from an allowlist file to the JSON
  report. Removing either lock, NOWAIT, or the explicit isolation level fails
  those tests.
- A rehearsal on copies of five dev markets (2 to 44 answers, one with Other),
  converted and not, through the real handlers: buys, sales, a multi-sell,
  limit orders placed and filled, a liquidity add, two drizzles, 300 random
  trades, an answer added where the market allows it, resolve, unresolve and
  resolve again. After every step the probabilities summed to one within
  7e-14 and nothing was created or lost beyond 2e-8. Both copies traded
  identically until liquidity went in; then each drizzle of Ṁ150 lost the
  unconverted copy Ṁ86-124 in its worst outcome and the converted copy
  nothing.
