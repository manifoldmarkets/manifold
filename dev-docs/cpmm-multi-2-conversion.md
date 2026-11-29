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
- an added answer splits Other the `cpmm-multi-2` way;
- buying several answers at once (`multi-bet`, API only) is refused with a 400;
- a trade or multi-sell that would leave the answers more than 1e-6 from
  summing to one is refused with a 403;
- undoing a resolution restores probabilities from the pools rather than from
  the last bets.

Single-answer buys, sales and limit-order fills price the same until a `p`
moves.

Per market, in one READ COMMITTED transaction (`backend/shared/src/cpmm-multi-2-conversion/convert.ts`):

1. Lock the market's row, then its answers' rows (`for update`, giving up
   after 10 s), as bets do. A bet, sale, limit order or new answer in flight
   finishes first; one that starts after waits, then runs again on
   `cpmm-multi-2`. The drizzle and resolution, which lock in the other order,
   either wait or deadlock and run again (the drizzle retries; a manual
   resolution at that moment fails with an error and can be resubmitted, as it
   can against any concurrent bet).
2. Re-check every screen on the locked rows, at the database's clock, counting
   resting limit orders only now.
3. Write the mechanism, read both rows back, and roll back unless every pool,
   probability, payout in each outcome and the pending liquidity are
   identical and nothing else on either row changed.
4. Insert an `audit_events` row (`name = 'convert to cpmm-multi-2'`,
   `user_id` = the operator) holding the market as it was.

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

- open: not deleted, not resolved, not closed; MANA, with no sweepstakes twin;
  `MULTIPLE_CHOICE` (numeric, date and multi-numeric never convert);
  `cpmm-multi-1`, the same in the column and the data;
- answers sum to one (`shouldAnswersSumToOne`), 2 to 50 answers, none
  resolved;
- every pool side a positive finite number, every `p` exactly 0.5, every
  answer within 0.01%-99.99%, the probabilities summing to one within 1e-6,
  every stored probability within 1e-6 of its pool's;
- `subsidyPool` on record, finite and not negative (a market whose data lacks
  it pays its liquidity providers nothing when it resolves, converted or not:
  `getMultiFixedPayouts` adds it as it is; 2 of the 3,317 unresolved
  sum-to-one `cpmm-multi-1` markets on dev);
- no limit order neither filled nor cancelled (expired ones count until the
  scheduler cancels them);
- `cpmm-multi-2` can take liquidity: an answer within 1%-99%, and the drizzle's
  add (`addCpmmMultiLiquidityAnswersSumToOneV2`) of what is pending, or Ṁ1,000,
  holds every price to 1e-9 and raises the pools' payout in every outcome by
  the amount, to a millionth of it.

## Before any production wave

- PR #4124 (cpmm-multi-2 follow-ups: solver band, Newton fallback, added-answer
  floor) is merged, and the API and the main scheduler (which runs the
  drizzle) run a revision that includes it. Check the API's with
  `gcloud compute instance-groups managed list --project mantic-markets --format="value(name,instanceTemplate.basename())"`
  (the template ends in the git sha), and the scheduler's the same way.
- Every live API and scheduler revision includes #4102 (176e9942f), which reads
  `cpmm-multi-2`, and nobody will roll back past it. Code from before it can't
  price a converted market.
- `CPMM_MULTI_2_CONVERSION_ENABLED` stays `false`. This script is the only way
  markets convert.
- Run from a clean checkout of `main` that includes this tool (for example a
  detached worktree at `origin/main`), never a dirty one.
- Do a dev wave first, end to end, and look at a few converted markets on the
  dev site.

## Commands

1. List the candidates. Run
   `backend/scripts/convert-mc-to-cpmm-multi-2-eligible.sql` read-only
   (Supabase SQL editor, or psql in a read-only transaction). On dev it took
   35-250 ms and listed 225 of the 245 open sum-to-one `cpmm-multi-1` markets: it
   reads contracts by outcome type, close and resolution time, then each
   candidate's answers and limit orders by market. Copy the `id` column,
   quietest markets first, into an allowlist file, one id a line (`#` starts a
   comment; slugs and market URLs work too). Start with a short list, e.g. the
   first 10.

2. Dry run (locks and writes nothing):

   ```shell
   cd backend/scripts
   firebase use prod
   npx ts-node convert-mc-to-cpmm-multi-2.ts wave-1.txt
   ```

   It prints the database it is connected to, then for every market
   `WOULD CONVERT` or `REFUSED` with its reasons, its answers' pools, `p` and
   probabilities before and after, what the pools pay if each answer wins, and
   the liquidity check. The JSON report's path is printed at the end
   (`--out <path>` to choose it).

3. Apply:

   ```shell
   npx ts-node convert-mc-to-cpmm-multi-2.ts wave-1.txt --apply --env prod --operator <your admin user id> --limit 10
   ```

   `--env` must name the database the script is connected to (worked out from
   the connection, not the Firebase project), and `--operator` an admin who
   exists there. `--limit N` takes the first N listed markets;
   `--stop-on-error` stops at the first unexpected failure. Running the same
   list again is safe: converted markets report `ALREADY cpmm-multi-2`. A key
   that could name two markets (an id that is also another market's slug, or
   a shared slug) is reported `AMBIGUOUS` on a dry run and stops a real run
   before anything converts; list that market by id or URL. The exit code is
   non-zero if any market failed unexpectedly or any key was ambiguous.

## Reading the report

- `counts`: converted (or, on a dry run, eligible), refused, already
  converted, not found, ambiguous, and `error` (failed unexpectedly: rolled
  back, market as it was).
- Every converted market prints "unchanged: every pool, probability, payout
  and the pending liquidity are identical before and after". The check runs
  inside the transaction; a market where anything else changed is rolled back
  and reported as an `error`, never converted.
- `refusalCounts`: why markets were refused. A refusal is not a failure;
  `resting_orders` is the usual one, and the market can go in a later wave
  once its orders are filled, cancelled or expired.
- `announcement.error` means the request to rebuild the market's page wasn't
  sent (on production, usually a missing `API_SECRET`). The page is rebuilt on
  the market's next trade.
- Keep the JSON file with the wave's notes. `audit_events` has the same per
  market (`select * from audit_events where name = 'convert to cpmm-multi-2'`).

## Stop the wave if

- any market reports `error` (look at the message: a lock timeout `55P03` just
  means something held the market for 10 s and it can be run again; anything
  else, stop and investigate);
- a dry run shows markets passing that you didn't expect, or the allowlist
  resolves to markets you didn't mean (check the slugs it prints);
- after a wave: the scheduler logs `drizzleMarket failed` for a converted
  market, bets on converted markets fail with 403s about summing to one, or
  users report prices moving without trades.

## If a converted market misbehaves

There is no reverse tool. The options:

- Close trading on it (an admin sets its close time to now) while you look.
  That stops new trades; the pools and positions stay as they are.
- Fix the `cpmm-multi-2` code path. Converted markets run the same code as
  every new multiple choice market, so a fault there isn't specific to them.
- Resolve it, or resolve it N/A, as with any market: payouts read the pools
  and shares, which converting didn't touch.
- Flipping `mechanism` back to `cpmm-multi-1` by hand is only sound while every
  answer still holds `p = 0.5` (no liquidity drizzled in and no answer added
  since the conversion), under the same locks, and the tool won't do it. Once
  any `p` has moved, `cpmm-multi-1` would misprice the market: don't.

## How it was tested

- `backend/shared/src/cpmm-multi-2-conversion/*.test.ts` (in CI): every
  screen; the conversion, its idempotence, its audit row and its rollback when
  anything but the mechanism changes, against PGlite with the real contracts
  trigger; the order the locks are taken in, and a market that closes while
  the conversion waits for them; the allowlist, ambiguous keys, the
  environment and operator checks, and the report.
- Against a real PostgreSQL with the repo's schema (outside CI): the
  conversion waits for a transaction holding the market and is refused for
  the limit order it placed; a bet waiting behind the conversion then trades
  on `cpmm-multi-2`; a drizzle that read the market before it converted runs
  again and adds the lossless way; races of the conversion against real bets,
  limit orders and liquidity adds; the script's command from an allowlist file
  to the JSON report. Removing either lock, or running at SERIALIZABLE, fails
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
