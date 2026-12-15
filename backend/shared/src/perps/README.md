# ManiPerp Perpetual Futures

This folder contains the backend engine for the ManiPerp perpetual futures
market type. The compiled default is gated by `PERPS_ENABLED` in
`common/src/envs/constants.ts`; API incidents use `PERP_TRADING_MODE` as
described below.

The code is intentionally self-contained so the feature is easy to remove if we
decide to sunset perps. Nothing under `backend/shared/src/perps/` is imported by
the existing CPMM / multi / numeric code paths; integration points are narrow and
explicit (see "Integration points" below).

## Next-price market orders

Public `openOrAddPosition` and `closePosition` enqueue all user orders. There is no synchronous cached-price execution path. `runOracleUpdate` performs liquidation and ADL, then settles eligible queued orders in the same serialized transaction. Existing private settlement math handles fees, margin, partial closes, harmonic entry merging and atomic flips.

The `perp_orders` migration is required before deploying the API or scheduler. One pending trade and one pending close per user and contract are enforced by a partial unique index, so a waiting open or add never blocks an exit; closes settle first. Orders cannot be cancelled. Idempotent retries return the same instruction. A missing bound position rejects an add, close or flip instead of creating an unintended fresh position.

Submission changes no market state, so it takes no contract lock: it runs at READ COMMITTED under the user's row lock, and the unique indexes decide replays and one-per-kind. Submissions to one market therefore run side by side and never queue the oracle tick. (Under SERIALIZABLE behind the contract lock, each snapshot predated its wait, so a burst aborted and requeued itself and starved the tick.) On a size-fee market, an allowance below the fee at the current pools is refused at submission rather than accepted to fail at execution.

BTC, xStocks and daily publisher sampling timestamps use request start. Shared xStocks snapshots retain that original timestamp across feeds. Provider-stamped feeds (`isProviderStampedFeed` in `common/perps/orders.ts`: MNX, and Adjacent's MSRY) additionally require the provider's production stamp to be after submission, less `PROVIDER_SOURCE_CLOCK_ALLOWANCE_MS`: MNX's mark time, and the start of the one-minute bucket MSRY's value was recorded in. Re-received cached values do not qualify. Daily source timestamps describe reporting periods, so those feeds use their accepted observation time. This execution rule does not claim to remove all upstream cache latency or predictable published-index moves.

While an order waits, `USER -> BANK:PERP_ORDER_ESCROW` holds its cash. `PERP_ORDER_RELEASE` returns it inside the same transaction as fill, rejection or expiry. The ordinary margin and fee transfers then execute. Pending cash never enters long or short backing, so the existing contract-ledger-equals-pools invariant remains unchanged. Pending cash is included at face value in authoritative user-contract metrics with zero profit.

Pending orders cause unchanged-price observations to be persisted, avoiding a wait-for-a-different-number deadlock on fast feeds. If a previously published eligible observation was missed, refund and reject rather than selecting a later price. To keep misses rare, a bounded fast tick that gives up while orders wait is retried without bounds (applied late rather than skipped). The mark also advances only once nothing still waits on it. Under the contract lock, before writing anything, an update checks for an order still eligible at the current mark, and for a persisted point the mark skipped while an order waits on it (an overlapping scheduler, or an apply that failed after persisting). If either exists, it rolls back, catches up (settles that backlog, or replays the skipped point as its own update, gated by the incoming point's provider health and notified at its own price), and retries. A backlog past one tick's budget, an order committed while a tick ran, or a point another scheduler landed first then fills at its own price instead of being rejected. The check can only see committed orders, so submission stamps `created_time` as its last statement: an order becomes visible within the commit of its stamp, long before the tick of the next point sampled after it. Catch-up and the post-tick follow-ups are bounded as the update is. Orders still contended after their attempts are no longer waited on. All rounds for one incoming point share a single `MAX_CATCH_UP_ROUNDS` budget, after which the update advances regardless, so waiting orders cannot hold back the mark and the liquidations it carries; whatever still waits is then rejected as before. Each order settles in its own savepoint: lock or serialization contention leaves it pending at the same price for a follow-up transaction (and scheduler housekeeping), and any other failure, including an engine invariant, rejects and refunds that order only; neither can roll back the price, liquidations or ADL. At most `PERP_ORDERS_PER_SETTLEMENT` orders settle per transaction; the rest continue at the same price in follow-up transactions. Expiry runs from oracle dispatcher housekeeping even during provider outages. Completed orders create durable outbox work relayed to the API writer, which pays creator bonuses for fills, broadcasts the new balance (scheduler broadcasts reach no browser), and notifies the trader when an order is rejected or expires. The betting streak is credited on submission, the trader's own action, as immediate trades did.

`PERP_TRADING_MODE` gates submissions only; orders already queued still fill. To stop them, drain with `backend/scripts/refund-pending-perp-orders.ts --apply` (or toggle MANA trading off site-wide). Roll back by pausing trading and running that drain before deploying code that does not know `perp_orders`, never by selectively repricing orders at the current cache.

Deployment requires a coordinated cutover, in this order: stop exposure increases (`PERP_TRADING_MODE=reduce-only` on the API), apply the migration, deploy **both** scheduler instances (`prod perps` settles fast feeds and daily publishers; `prod main` applies the DAU feed through update-stats), deploy the API from a clean checkout at the PR head, then merge, which deploys the web client through Vercel. The new schedulers are inert while no orders exist, and an API that queues orders before `scheduler-perps` can settle them would strand closes. Invalidate old bundles before reopening. Both trade endpoints now return `{order}`. Old clients must migrate; do not keep an immediate-fill compatibility route. No deployment is performed by the implementation branch.

## Files

- `engine.ts` — the authoritative entry point. Exports:

  - `openOrAddPosition(contractId, userId, direction, mana, leverage, idempotencyKey?)`
    — opens a new position or adds to an existing same-side position. An opposite-side
    position is closed atomically before the new side opens. Returns
    a durable next-price order; submission does not open a position.
  - `closePosition(contractId, userId, direction, idempotencyKey?, expectedOpenedTime?)`
    — queues a close of the bound position at the next eligible oracle price, credits/debits mana, and
    writes a `close` event. The optional opening timestamp prevents a stale client
    from closing a replacement position. Receipt/event `pnl` is settlement payout
    minus original deposited margin, so it includes funding; `pricePnl` preserves
    the paper's price-only π for diagnostics.
  - `runOracleUpdate(contract)` — applies liquidations + ADL at the latest oracle
    price. Called by the hourly scheduler.
  - `runFunding(contract)` — applies one funding period to all open positions.
    Called by the hourly scheduler.
  - `resolvePerp(contractId, resolverId)` — settles every open position at the
    current oracle price and returns remaining pool balances to the creator.
    The API continuation then broadcasts the resolved contract and metrics,
    refreshes both the market and embed pages, records the edit/analytics event,
    and sends ordinary resolution notifications using each final position's
    margin and payout (not lifetime market turnover).

  Every mutating call acquires a `pg_advisory_xact_lock` keyed on the contract id
  so per-contract state transitions are serialized. Order submission is the
  exception: it changes no market state (see the order queue above).

- `queries.ts` — small SQL helpers used by `engine.ts` to keep the engine focused
  on state transitions rather than SQL construction. Row ↔ object converters live
  here too (e.g. `rowToPosition`).

- `user-contract-metrics.ts` — rebuilds `user_contract_metrics` rows for a perp
  contract from its events + positions. The engine is the authoritative writer
  for current/lifetime fields; engine upserts preserve the period-history block.
- `user-contract-metric-periods.ts` — reads one repeatable database snapshot and
  derives day/week/month `ContractMetric.from` values by reversing recent
  append-only events from authoritative current positions. The period job
  patches only `from`, so it cannot overwrite a concurrent trade or funding
  update.
- `season-profit.ts` — league-season P&L per (user, PERP): the same replay
  from one repeatable snapshot, with the season start as the boundary. See
  "League seasons".

## Pure math

All pure math (funding, liquidation, ADL, entry/exit accounting) lives in
`common/src/perps/amm.ts` and is unit-testable without a database. Formulas come
from the ManiPerp paper; see `PerpContract.data` for parameter knobs.

## API surface

Endpoints are registered in `backend/api/src/routes.ts` and schemas live in
`common/src/api/schema.ts`:

- `POST /create-perp` (admin) — creates a new perp market. Launch-manifest
  feeds automatically receive their environment-specific required topic; the
  admin form defaults to unlisted and can apply the full reviewed launch
  recommendation in one click. The caller must be the environment's official
  Manifold account; the market's owner is the `creatorAccount` selection
  (`common/src/perps/creator-accounts.ts`): `manifold` (default, the official
  account) or `mnx` (the verified `@MNX` partner account, accepted only on MNX
  feeds). Both are pinned by user id per environment (`MNX_CREATOR_IDS` in
  `backend/shared/src/perps/creator-accounts.ts`); MNX stays unavailable
  where no id is configured, and creation refuses a pinned id whose account
  no longer carries the `MNX` name. The selected account pays the backing at
  creation and receives the residual pool at settlement, so a partner owner
  must already hold the backing. New markets preserve their per-side initial
  backing for later preflight auditing.
- `POST /place-perp-trade` — opens or adds to a position.
- `POST /close-perp-position` — closes all of a position, or the
  `fraction` of it given (see Partial closes).
- `GET /get-perp-positions` — reads open positions for a contract (optionally
  filtered by `userId`).
- `GET /get-oracle-price`, `/get-oracle-price-series` — read oracle data.
- `GET /get-known-oracle-feeds` (admin) — autocomplete for the admin create page.
- `POST /internal-write-oracle-price` (admin-authed, intended for bots) — writes a
  single `(feed_id, ts, price)` row idempotently.

The web client sends a 10-character `idempotencyKey` with each open/add/flip or
close. The key, request, and response snapshot are stored on the append-only
event, and partial unique indexes ensure a retry cannot apply the balance
mutation twice. API callers should reuse the same key after an ambiguous
network failure and generate a new key only for a genuinely new action.

## Cash backing

The M$ transaction ledger is the cash source of truth, while `poolLong` and
`poolShort` describe how that cash is allocated between sides. Every
cash-moving engine transition checks, before and after mutation:

`net M$ txns into the contract = poolLong + poolShort`

Only sub-millimana floating-point dust is tolerated. Creation, open/flip,
close, factor-zero ADL, funding, and resolution fail atomically if the ledger
and pools diverge. This is required because the generic transaction primitive
does not maintain a balance column for `CONTRACT` senders.

## Partial closes

`close-perp-position` takes an optional `fraction` in `(0, 1]`; omitting it
closes the whole position. The exit math is **linear in the position**: π is
linear in `q`, and both the payout and the two pool debits are linear in π and
`c`, so closing `z` of a row pays exactly `z` times what the full close would
have paid, debits exactly `z` of each pool delta, and leaves the book in
precisely the state it would have been in had the trader opened `1 − z` of that
position and closed a separate `z` one.

That is why the survivor keeps its **entry price**, its **leverage**
(`ℓ = q/c` is invariant under the split) and therefore its **liquidation
price**. Reducing exposure never moves the price at which what is left gets
liquidated. `openedTime` is preserved too, so `expectedOpenedTime` still
matches on the next close.

Three rules keep the split honest:

- The two halves are produced by **subtraction**, not by scaling both with `z`
  and `1 − z`: they must add back up to the original exactly, because
  `metric-periods.ts` reconstructs the pre-close row by adding the event's
  deltas onto the survivor, and a split that does not conserve leaves that
  replay drifting on every partial close.
- `PERP_MIN_CLOSE_FRACTION` (1%) is the smallest close worth its own event —
  below it the trade mints an event and a streak for a change the trader
  cannot see.
- `PERP_MIN_REMAINDER_COST_BASIS` promotes a close whose **remainder** would be
  dust into a full close, so `fraction = 0.9999` cannot strand a row of a few
  thousandths of a mana that still accrues funding every period. The bound is
  on the remaining cost basis rather than on `1 − fraction`, because that is
  the quantity that has to stay meaningful. The response's `fraction` is what
  actually happened, which can exceed what was asked for; the stored
  idempotency `request` holds the **requested** value and the `response` the
  **actual** one.

A partial close also has to be bound to the row it was **sized against**.
`expectedOpenedTime` cannot do it: the survivor keeps its `openedTime`, so a
request sized against the pre-close row passes that check and then applies its
fraction to the smaller survivor, closing far less than was previewed and
saying nothing. Callers therefore send `expectedSize`, which is compared to the
locked row within `PERP_EXPECTED_SIZE_TOLERANCE` — representation dust only, so
funding scaling the row, an ADL haircut, or another partial close landing first
all correctly produce a 409. Full closes skip the check: "close everything" is
unambiguous at any size, and a spurious 409 on the one operation a trader may
urgently need is a worse failure than any it would prevent.

Partial closes are rate-limited per user (60/hour); full closes are **never**
rate-limited, for the same reason. The limit exists because the 1% minimum is a
fraction of the current _remainder_, so repeated 1% closes decay geometrically
rather than terminating: from an M$100 cost basis it takes ~917 of them to
reach the dust floor, and more on a larger position.

There is still no fee on a close — the taker fee is charged in full at open —
so a partial close realizes its own `z` share of the fees the position already
paid, and the remainder carries the rest. Solvency, the escrow check and the
open-interest capacity rule all run unchanged: a partial close only ever
reduces open interest, and its state is asserted with the same
`assertPerpStateSolvent` the full close uses.

## Taker fee

`common/src/perps/fees.ts`. Fees still apply to queued execution. The following
history describes the earlier immediate-fill model: trades executed at the
cached oracle price, and with zero fees that price was a free option for latency bots (2026-08-07: two
bots extracted ~M$70k from the BTC perp pools by sniping the then-15s tick at
a measured edge of ~1.5 bps of notional per round trip).

**The fee inverts how the tick rate matters, so read the two regimes
separately.** With NO fee, every tick is worth exercising, so total harvest
over a fixed window is `(W/T) · |move|(T)`, and since per-tick movement grows
only as ~√T, shortening the period makes extraction WORSE as 1/√T. With a fee
`F`, only ticks whose move exceeds `F` are worth taking, and the frequency of
those was measured on the BTC feed at ~T^1.95 — so the same shortening now
makes extraction dramatically BETTER for us. That is why the 2026-08-17 change
to a 5s poll is a mitigation and not a regression: it is only correct because
the fee exists. Do not remove the fee and keep the fast tick — that combination
is the worst of both, and it is the one this paragraph originally warned about.

The fee is SIZE-DEPENDENT, charged on NOTIONAL when a position is opened or
added to — closing is free, so this is the whole round-trip cost, visible up
front. The marginal rate at pool-share `s` is `takerFeeBps + takerFeeImpact
· s²` bps (defaults 10 and 0), charged as its integral over the added
notional `[N0, N1]` — see `calcPerpSizeFee` and `perpOpenFeeQuote` in
`common/src/perps/fees.ts`, which every charging and previewing path goes
through. `s` is measured against the backing pool NET of the trader's own
standing contribution, which is what makes the fee splitting-proof per
account: the pool banks each add's margin, so pricing against the gross pool
would let sequential adds ride a depth the trader deepened themselves. That
contribution is `min(costBasis, positionValue) + takerFeeCostBasis` — the
trader's CLAIM on the pool — what a close would hand back right now — which
is the same `min` `calculateAvailableCover` and `applyADL` already use, so
the fee agrees with the solvency math rather than contradicting it. The
mark-to-market floor matters because `costBasis` never shrinks when a closing
counterparty is paid out of this trader's side: once that payout happens the
raw basis deducts mana that really has left the pool, and since the fee is
quadratic in 1/depth the error squares (measured: a 1× long 40% underwater on
a market whose counterparty had realized quoted 951× a fresh account's fee
for the identical added notional, 97.4% of its own margin). The `min` cap
matters in the other direction — unrealized profit is a claim on the OPPOSING
pool, not mana this trader posted, so it must not enlarge the deduction.
⚠️ Note the asymmetry this buys: a MARK MOVE moves no mana (only closes,
factor-0 ADL and resolution do), so an UNREALIZED drawdown releases part of
the deduction while every mana is still in the pool — two holders identical
but for entry price pay ~30% different fees at impact 90. Deliberate (it
prices the claim, not the history) and bounded by the trader's own posted
margin, but it is a live calibration question, not a solvency one. The taker-fee basis
stays outside the `min`, uncapped: those were paid in cash and are not part
of the position's mark. Splitting-proofness is unaffected: at a fixed mark an
add of margin `m` raises costBasis AND positionValue by `m`, so
`costBasis − positionValue` stays constant across a trader's own adds and the
netted quantity still grows by exactly the margin the pool banked — an
underwater holder telescopes just as exactly as a flat one. A fresh
position that is share `S` of that depth
pays `base + (impact/3)·S²` bps effective — honest sub-10%-of-pool flow pays
~base while pool-scale entries pay multiples of it, and the TOTAL is
deliberately uncapped (only the base config is capped at 100 bps).

The fee is DIRECTION-BLIND by design (decided 2026-08-21): it scales purely on
how much of the pool a position absorbs, so a fresh long and a fresh short of
the same notional pay exactly the same, whatever the open-interest skew. This
comes up every time someone notices that on a long-heavy book a new short is
recapitalising the very pool the longs get paid from (`closePosition` draws a
long's profit from `poolShort`, and a short's margin and fee are both credited
there). It is deliberate: imbalance already has two dedicated mechanisms —
funding, which continuously pays the scarce side, and the OI cap, which hard-
blocks the crowded one — and making the fee a third would double-subsidise,
add a gameable dimension (skew the book to unlock a cheaper entry), and break
the splitting-proof telescoping, which needs a depth that does not move with
book state. Do not add an open-interest term here without revisiting all
three. When
reconciling a `PERP_TAKER_FEE` txn, `data.feeBps` is the EFFECTIVE rate
actually paid and `data.feeBase` the configured base at trade time — do NOT
expect fee = base × notional on a market with a nonzero impact. Every snipe
needs an entry, so an open-only fee taxes each round trip exactly once; at
the 10 bps base only oracle moves > 10 bps per tick clear one (7 occurrences
in the BTC feed's first 31h). Never charged on liquidation, ADL, funding, or
resolution. The fee is credited to the trader's side backing pool, so it
recapitalizes the market rather than accruing to the platform (tracked in
`collectedFees.liquidityFee`), and moves real mana (`PERP_TAKER_FEE` txn
user → contract) alongside the margin debit, so the cash-backing invariant
above is preserved. The position tracks its cumulative opening fees in
`takerFeeCostBasis` (kept separate from margin so leverage/liquidation math
is untouched), and every user-facing PnL number — the position card, close
receipts, portfolio metrics, period metrics, and the trade panel's profit
ladder (`getPerpProfitScenarios`, via `getPerpPriceForUserFacingPnl`, solves
for the price at which that PnL reaches each tier, so every tier is net of the
fee and agrees with the card; the ladder is built on the row the trade RESULTS
in, so on an add it covers the merged position — held margin and fees included,
the only base the card can show — and drops any tier the row already exceeds
at the mark) — subtracts it: a fresh position starts at PnL = −fee. Admins tune
both knobs live per market via `update-perp-config` (base 0 disables the
flat part, impact 0 the size part); contracts created before the fields
existed default to base 10 / impact 0 at trade time.

The fee also changes what a trade COSTS to place: the debit is margin plus
fee, and on a flip the closed leg's free payout may fund it. Both the engine's
`Insufficient balance` reject and the trade panel's client-side check go
through `calculatePerpOpenCashFlow` in `common/src/perps/fees.ts` with the
quoted fee as an input (never recomputed from bps), so the preview cannot
disagree with the charge. The panel therefore opts out of `BuyAmountInput`'s
margin-only balance check (`disregardUserBalance`) — that check both passed a
max-balance open the fee makes unaffordable and blocked a payout-funded flip.

**Two channels, two rates.** `takerFeeBps` is the WEB base. Opens
authenticated with an API key instead pay `max(takerFeeBps, takerFeeApiBps)`
— see `getPerpEffectiveTakerFeeBps`, which the engine calls with the
auth-derived `isApi` flag (`auth.creds.kind === 'key'`, never
client-supplied). Unset or 0 means API flow pays the web base. The `max()`
is deliberate: a misconfigured API rate below the base can never hand bots a
discount, but it also means a submitted value at or below the base is a
silent no-op — `update-perp-config` echoes `effectiveTakerFeeApiBps` so an
operator can see what will actually be charged. Both rates are tuned live
per market via `update-perp-config`; setting `takerFeeBps: 0` disables the
fee for WEB only, and does NOT disable it for API flow while
`takerFeeApiBps` is set. Closing is free on both channels.

Why per-channel: the 2026-08-19/20 BTC drain was API-key flow (5 API accounts
were 85% of opening notional over that week against 135 web traders), so a
flat raise would tax the honest web majority for the bots' edge. A bot can
still dodge by scripting a session token — this is a raised bar and a clean
ToS line, not a wall; next-price execution now addresses the cached-fill window.

The two rates carry different domains — `PERP_TAKER_FEE_BPS_MAX` = 100,
`PERP_TAKER_FEE_API_BPS_MAX` = 300 — and neither is validated against
`maxLeverage`. Because the fee is charged on NOTIONAL but bites MARGIN —
`fee / margin = effectiveBps × leverage / 10_000` — the engine rejects any
open whose fee reaches `PERP_MAX_FEE_SHARE_OF_MARGIN` (0.5) of its own
margin. That bound covers both routes in: a fat-fingered flat rate (the top
of the API range crosses it above 17×) and extreme leverage meeting extreme
size (at impact 10, a position 3.5× the backing pool costs 51% of margin at
100× — roughly the largest short BTC's OI cap permitted on 2026-08-21). It is
unreachable at leverage ≤ 50 for any size the OI cap allows on a balanced
book, so it costs nothing in false rejections.
That floor is what keeps a fat-fingered rate survivable rather than
catastrophic; honest settings never approach it.

## Funding basis

Each market has a `fundingBasis`. The next funding event uses the basis and
cap in effect when it takes the market lock, including for existing positions.

- **Margin** is the default when the field is absent. The rate uses entry
  open interest (the sum of position sizes on each side). The paying pool
  transfers a fraction of its balance. Each side scales position size and
  margin by its pool's factor, leaving leverage and entry price unchanged.
- **Position value** (`notional`) uses the same imbalance formula on units
  (`size / entryPrice`). At oracle price P, position value for funding is
  `units × P`. A payer owes `abs(rate) × units × P`, capped at its remaining
  equity. Debiting margin leaves size and entry price unchanged, raises
  leverage and brings the liquidation price closer. Receivers earn the same
  rate on their own position value, added to margin. If payers cannot cover
  that amount, receivers split what was collected in proportion to units.

For receivers, `notionalFundingReturn` (rate) and `fundingPerPeriod` (mana)
give upper bounds at the quoted mark and rate. Aggregate units cannot tell
how much payer equity remains. For example, a 1% rate on five units at 99
quotes up to M$4.95. If the only payer has M$0.01 left and this is the only
receiver, the credit is M$0.01.

Changing basis through `update-perp-config` requires `maxFundingRate` in the
same write. A margin cap applied to position value could charge 100 times
as much. The transaction stamps `fundingBasisTime` and, on a switch to
position value, sums the locked positions into `openUnitsLong` and
`openUnitsShort`. Explicitly setting an absent basis to `margin` records the
default without marking a switch. The console accepts a plan with one
`slug basis annualCapPercent [maxLeverage]` per line. It converts each cap
using that market's period and checks the reviewed config under lock.

### Position events and exits

- A notional `funding` row has zero size and original margin deltas. Its
  signed `costBasisDelta` records the difference between the stored margins
  after and before funding so summed deltas replay correctly. Event data
  preserves the calculated payment before margin rounding and includes
  `fundingRate`, `basis: 'notional'`, `notional` and either `charge` or
  `credit`. Margin funding rows carry `fundingRate` and change size too.
- A flat or losing payer with less than M$0.01 of equity left is liquidated.
  The charge precedes the `liquidation` row with `reason: 'funding'`, which
  removes the remaining position.
- If a profitable payer would have less than M$0.01 of margin left, it closes
  at the oracle price. A single `close` row records `reason: 'funding'`,
  `fundingCharge` and `payout`. The payout is remaining equity after the
  charge. There is no separate funding row for that exit.

### House share on position value

The receiving pool gets all funding collected, including charges withheld
from forced exits. It pays the profits of traders on the crowded side. The
house keeps any funding left after receiver credits in that pool to back
those profits.

A pool's surplus is its balance less its own refundable margin reserve and
the other side's unrealized profits. The paying pool's surplus stays the
same except for dust forfeited in liquidations. The receiving pool's surplus
rises by exactly the charges collected less the credits paid, which is never
negative. Funding alone cannot trigger ADL. Only forced close payouts reduce
total escrow.

For example, at a price of 120, a long with 10 units entered at 100 has
M$200 profit and M$10 margin. Funding at 1% costs M$12, so the long closes
and gets M$198. A short with 5 units earns M$6 on its M$600 position value.
The house keeps the other M$6 in the short pool. Escrow falls from M$1,110
to M$912.

## Funding imbalance

The funding rate uses each side's exposure on the current basis.

`f = I(max(OI_L, OI_S) / min(OI_L, OI_S)) × f_max`, signed toward the crowded
side.

The pools hold _margin_, so their ratio only tracks exposure when both sides
run comparable leverage. Where they don't, the two disagree in sign, and a
pool-derived rate pays the crowded side and charges the scarce one — the
opposite of what funding is for. On 2026-08-08 two of the four live markets
were doing exactly that (BTC held 454k long vs 348k short of notional on pools
of 59.6k vs 83.0k; the OpenRouter market, 1.96 long-heavy on 0.82 pools).

`runFunding` recomputes open interest from the positions it holds under the
advisory lock. `openInterestLong` / `openInterestShort` track entry exposure
and `openUnitsLong` / `openUnitsShort` track units. The engine updates both
pairs on every transition that can change a position
size, so read paths (market page, chart, bet panel, embed) can show the live
rate without loading positions — always via `getPerpFundingRate`
(`common/perps/funding`), never by calling `computeFundingRate` with pools.
If either unit count is missing, the display uses entry exposure on both
sides. Missing entry exposure reads as zero.

Both sides must have open positions for funding to run. If either side is
empty, the rate is zero and the house collects nothing.

## Exposure capacity

Opening, adding, or flipping into a side is limited by what the opposing side
can back. That is two things: its unreserved pool cover, plus the notional it
already has at risk and funds out of its own losses. Unreserved cover is the
opposing pool minus each opposite-side position's currently refundable value
(capped at its cost basis), matching the reserve definition used by ADL
solvency:

```
matched credit = min(opposing OI, 10 × opposing reserves)
side OI       <= min(10 × max(opposing pool - opposing reserves, 0) + matched credit,
                     10 × opposing pool)
```

This is a launch guardrail in addition to the ManiPerp paper. It preserves high
leverage for small positions while preventing a new, initially flat position
from creating unlimited future claims against finite backing. The cap applies
only to exposure-increasing actions; users can always reduce or close existing
positions. Funding, oracle movement, or legacy state can move a side above the
limit, in which case further opens are blocked until capacity recovers.

Read the multiple as an adverse move of 1/10. Over such a move this side's
profit is `OI/10`, and the opposing side funds it twice over: from the pool it
has already lost into (`availableCover`), and from the margin it is about to
lose (`matched credit`), which is forfeited into that same pool. Crediting only
the first term compares a NOTIONAL quantity against a MARGIN one and ignores
opposing notional entirely, so a market could refuse the trade that would
balance it while still accepting the trade that worsened it — on 2026-08-31 the
BTC market held 734,349 long against 928,994 short of notional, a short-heavy
book, and had 1,129 of long headroom against 544,752 of short. The two terms
telescope to at most `10 × opposing pool`, which the final `min` also enforces
directly for books whose cover has gone negative.

## Cross-side deficit transfer

A side's pool can end up below that side's own refundable margin: short profits
are paid out of `L` (see `closePosition`), and while the longs are underwater
their reserve `Σ min(costBasis, value)` is small, so those payouts pass the
solvency check — but the reserve grows back toward `Σ costBasis` if the price
mean-reverts, and the mana has already left. Twice in production: UK carbon
2026-08-07 and the OpenRouter open-weight share market 2026-08-29.

ADL cannot repair it. ADL scales profits and never cost bases, so the factor
clamps to 0, the winners are settled and removed, and the deficit remains with
no profit left to scale — `assertPerpStateSolvent` then sees `-Infinity`.

`applyADL` therefore moves the deficit across from the other pool first, when
that pool holds at least that much above its own reserve. `assertPerpEscrowBalance`
checks `L + S` against one contract balance, so the split is an accounting
convention, not a custody boundary; the transfer conserves total escrow and
moves no user balance. It is all-or-nothing: a partial transfer cannot make the
book representable but would change the ADL factors on the way to the same
throw, so it can only ever turn a failure into a success. The donor is then
held at no less than its own reserve (see below). "At least that much" stays
exact: the hold mints whatever the donor lacks, so any allowance there would
let a real shortfall that grows a little each tick mint its way past escrow
tolerance on ticks that never check escrow. A surplus that is the deficit
exactly can therefore still round an ulp short of it (`64.1 − 0.1 < 64`) and
be declined, as before.

This does NOT stop principal being spent against an opposing side's unrealized
loss in the first place — it lets the pot honour the resulting claim out of its
own surplus. Reserving at full cost basis would prevent the spend, at the cost
of much lower profit capacity on every market. That is a separate decision.

## Solvency dust

ADL lands a side's factor a few ulps under 1 about a quarter of the time,
inside the `1e-12` relative tolerance. A debit far larger than the pool it
leaves then turns ulps of that debit into a shortfall the remaining book cannot
size: paying a 50,000 profit out of a 50,001 pool leaves the pool 7e-12 under
the 1-mana reserve it still holds, which `solvencyFactor` reads as `-Infinity`.
That used to fail a legitimate close right after ADL, and failed `resolvePerp`
deterministically, since it closes every position at one fixed price. A
factor-zero ADL settlement does the same to its own pool, and so does the
cross-side transfer to its donor: `100,000.01 − 100,000` lands 5e-12 under a
0.01 reserve.

Tolerating that dust is not enough. The later debit that drains the pool is far
smaller than the one that left the gap. Margin funding scales a receiving pool
and its positions by the same `1 + g`, so a gap below a reserve grows with the
pool until it is no longer dust. So `debitPool` reconciles it where it is made:
when a close or settlement would leave a pool short of what it owes (its own
side's reserve plus the other side's profit) by no more than the dust the check
could already have passed, the pool is assigned exactly what it owes and the
debited leg pays what actually left it. The payout falls short of the bare
profit by at most that dust (one ulp, usually), and escrow moves by at most an
ulp. A larger gap is a real deficit and still fails closed, as does anything
non-finite. The transfer's donor is held at its own reserve the same way.

What is left is residue at the book's own scale: an ulp of a 100-mana pool
against 5e-6 of remaining profit reads as a factor of `1 − 3e-9`. So
`assertPerpStateSolvent` and the open path share one predicate,
`isPerpSideSolvent`, that also forgives `getPerpSolvencyDust`: 1e-12 of the
largest pool, reserve or profit on the book, capped at 1e-6 mana.

**Deploy order:** `scheduler-perps` first, then the main scheduler, then the
API, back to back from one SHA. Stay clear of the daily `update-stats` run
(scheduled to start at 04:20 America/Los_Angeles), and don't trigger it by
hand during the deploy. Queued orders execute inside the oracle tick, so every
process that applies oracle points can leave the residue above:

- `scheduler-perps`: the fast feeds, and the hourly `update-perps` fallback.
- The main scheduler: `update-stats` applies the DAU point.
- The API: the admin `internal-write-oracle-price`, and `resolvePerp`.

Old code has no absolute tolerance. Its only path that refuses such a state on
its input is funding (`applyFundingWithSolvency`), and only `scheduler-perps`
runs funding. Until all three are on new code, an old process that meets the
residue may fail closed, as prod already does on dust: the order is refunded
as an execution fault, an open is rejected and its reserve returned, a
resolution fails and can be retried, or the tick halts until the next
successful new-code tick clears it.

Roll back in reverse, with `scheduler-perps` last. Old funding can then refuse
a book that new code left with residue, until a later successful ADL pass or a
small `add-perp-subsidy` top-up clears it. Watch for
`[update-perps] error updating <slug>`.

## Solvency halt (tick liveness)

`runOracleUpdate` always commits the new price. If the post-transition state
cannot be made solvent even after liquidations, ADL, and the transfer above,
the tick writes the price and `solvencyHaltTime`/`solvencyHaltReason`, and
writes nothing else — no pools, positions, events, or metrics.

Before this, that state threw and rolled the whole transaction back, so the
cached mark never advanced and every later tick re-derived the same failure
from the same state: a permanent wedge (12h in both incidents). A frozen mark
is strictly worse than the state it refuses to write — it is wrong on the
screen, it leaves trading OPEN against a dead price for a full
`maxOraclePriceAgeMs`, and it grows the deficit it is failing on. On 2026-08-29
a trader added to a position against a mark that had been frozen for four
hours.

Because the mark now stays fresh, the implicit staleness protection is gone, so
`assertPerpNotSolvencyHalted` gates opens AND closes explicitly. Scheduler
exits (liquidation, ADL, resolution) call the internal paths and are
unaffected. `add-perp-subsidy` is deliberately not gated: it is the rescue
tool. The first tick that applies cleanly clears the halt, so topping up the
deficit side is the whole runbook.

Pending liquidations and ADL stay pending across a halt and are re-derived by
the next tick at the newer price. A position whose liquidation is deferred that
way can escape it if the price rebounds — a real but bounded transfer, accepted
against a market that is otherwise dark for hours, and trading is halted
throughout so nobody can act on the gap.

Both callers log the halt with their own prefix (`[oracle-feeds]` /
`[update-perps]`), so the existing GCP alert policies page exactly as they did
when this threw.

Two consequences of committing the price that are easy to miss:

- **`runFunding` refuses a persisted halt, read under the contract lock.** Once
  a tick halts it has committed its price, so replaying that same point returns
  `ignore`/null and a caller checking only its own oracle result sees nothing to
  skip on. Funding would then run against positions whose liquidation and ADL
  are still pending — and unlike the tick that refused to write them, funding
  persists pools, positions, and events. Before the halt existed this was
  covered incidentally, by the throw taking funding down with it.
- **A halted contract re-applies the SAME oracle point.** Otherwise the halt is
  terminal: the committed price makes every retry a duplicate, so the pending
  transition is never applied and the halt never clears no matter how much
  subsidy is added. Restricted to an exact duplicate; a stale (older) point
  stays ignored.

### Deploy order

**API first, fully rolled out and drained, THEN the perps scheduler.** Not
"same SHA" — that is not sufficient during a rolling deploy. A new scheduler
writes a fresh mark alongside `solvencyHaltTime`; an old API instance does not
know the field, sees a fresh mark, passes the freshness gate, and will happily
persist trades against the inconsistent book. The open path does not
independently verify global solvency, so nothing else catches it. The new API
is inert until a scheduler writes the first halt, so leading with it is free.

The same asymmetry applies in reverse: **do not roll the API back while halt
rows exist.** Clear them first (top up the deficit side, let a tick apply, or
clear the field directly) or roll the scheduler back with it.

Provider health has the same deployment asymmetry: `oracleFeedHealth` requires
an upgraded API before the scheduler sends it in quotes. Before rolling an API
back with MNX markets present, set **`PERP_TRADING_MODE=halted`** and roll/drain
all API instances, then stop/roll back the MNX scheduler. Keep trading halted
until health-aware API and scheduler versions are restored and fresh checks
pass. Unlisting alone does not stop API trading. See the runbook for rollback.

## Oracle feeds

`backend/shared/src/oracle-feeds.ts` is the registry of known feeds: cadence
(`fast` | `daily`), sanity bounds, staleness threshold, and the required
`marketCreationEnabled` capability. Setting that capability to `false` keeps
ingestion, scheduler health checks, and existing-contract updates running
while both `create-perp` and the admin picker block new markets.

**The registry has no move-size cap, deliberately.** Bounds reject corrupt
data; they do not cap how fast a real value may move. Refusing a point
because it jumped does not make the price correct — the market keeps
executing against the last stored price, which is now knowably wrong — and a
temporal cap cannot self-heal, because the rejected point remains the
comparison basis. Validation that has to tell "corrupt" apart from "moved
fast" belongs in the adapter, where the source is visible: cross-exchange
agreement in `btc-price.ts`, `validateOpenWeightPublication` in
`open-weight-models.ts` (and its sibling `validateLabSharePublication` in
`lab-share.ts`), the published-value cross-check canary in
`votehub-average.ts`, and the untrusted-payload parser in `fear-greed.ts`.

Feed adapters live next to it:

- `mnx.ts` ? the live MNX derivative marks (fifteen since 2026-11-20) via a shared `fetchObservation`
  on the 2-second tick; see the detailed MNX section below.

- `btc-price.ts` — BTC/USD spot, median of Coinbase/Kraken/Bitstamp (all
  US-accessible; Binance geo-blocks US IPs).
- `xstocks-price.ts` — tokenized-equity USD prices (SPYx/QQQx/GLDx/NVDAx,
  xStocks by Backed), consensus median across each token's Solana USDC
  pools (Raydium/Orca account state fetched via `solana-rpc.ts`, decoded in
  `common/src/perps/solana-pools.ts`, unit-tested against captured
  accounts). Chain state only — every venue API evaluated came with terms.
- `votehub-feeds.ts` — VoteHub's published, time-weighted polling averages,
  parameterised by a `VoteHubFeedSpec` (average key, answer key, canary poll
  query, log prefix, rules, and `seriesEndsOn` for a cycle-bound series).
  Feeds: `trump-approval-rating` (via the thin `trump-approval.ts` wrapper,
  unchanged in behaviour), `vance-favorability` (JD Vance's Favorable
  share), `votehub-generic-ballot-2026` (Democratic share of the 2026 generic
  ballot — RETIRED: the series ended 2026-11-03 and its market settled
  2026-11-05), and the 2028 pair `votehub-generic-ballot-2028-dem` /
  `-rep` (both parties' shares of one `generic_ballot_2028` series — AWAITING
  SOURCE until VoteHub publishes it; `list-votehub-averages.ts` reports when
  it does, and the pending entry in `launch-manifest.ts` lists the promotion
  steps). Always a share, never a margin, so the price is strictly positive.
  The
  answer-key-parameterised reader and the cross-check canary live in
  `common/src/perps/votehub-average.ts`; the publish-on-change plus 12h
  heartbeat rule every slow feed shares is `common/src/perps/daily-feed-publish.ts`.
- `adjacent-msry.ts` — Adjacent's Misery Implied Index (`adjacent-msry`):
  implied U-3 unemployment plus implied CPI-U year-over-year, in percentage
  points, recalculated by Adjacent every minute. A fast observation feed on
  the shared tick, polled every 20s because Adjacent's quota is per
  organization (Pro: 30/minute, 20,000/day). The realtime tier needs
  `ADJACENT_API_KEY` (an optional secret: without it every poll fails as a
  provider error); the keyless public tier is 15 minutes delayed and only
  backs the chart backfill. The parser and observation rule (new minute,
  re-served minute, re-recorded minute, stale source) live in
  `common/perps/adjacent-msry.ts`; its bucket stamps make it
  provider-stamped for next-price eligibility. Because a minute can be
  re-recorded, the registry entry sets `sourceRevision: 'keep-published'`:
  the publisher keeps the published value for a re-priced stamp instead of
  withdrawing availability, as it does for MNX. Adjacent permitted the market
  in writing on 2026-10-28. Its credit shows on the market page, the /perps
  chart, embeds and the seven-day charts on feed, dashboard and activity
  cards, which show every perp's source; the /perps watchlist's row
  sparklines go without. The launch definition is in `PERP_LAUNCH_MARKETS`.
- `fear-greed.ts` — Alternative.me's Crypto Fear & Greed index
  (`crypto-fear-greed`, 0-100 sentiment points, documented `/fng/` API only).
  The parser in `common/src/perps/fear-greed.ts` treats every field as
  untrusted; the registry lower bound is 1 so a literal 0 print pauses the
  feed instead of publishing a non-positive price.
- `openrouter-tokens.ts` — one hourly fetch of OpenRouter's top-50 daily
  token totals prices THREE feeds over the same trailing-7-UTC-day window and
  the same denominator exclusions: `openrouter-open-weight-share`
  (`common/src/perps/open-weight-models.ts`), and the author-level
  `openrouter-anthropic-share` and `openrouter-chinese-lab-share`
  (`common/src/perps/lab-share.ts`). The audited author/model constants are a
  seed; the backend overlays operator classifications from
  `openrouter_lab_classifications`, discovers new subjects from both the
  catalog and live rankings, and exposes the pending queue at
  `/admin/model-classifications`. An unresolved subject over 1% of tokens
  halts only the Chinese-lab feed. One fetch also gates all three: if the
  newest complete day in the payload is more than
  `OPENROUTER_MAX_SOURCE_LAG_DAYS` behind today, nothing publishes, and a
  point whose dataset `as_of` regresses is refused.

Every slow-feed publisher carries the provider's own timestamp as
`source_ts` (the VoteHub day, the Fear & Greed reading time, the OpenRouter
`as_of`) and refuses, under the advisory lock, to publish a value the
provider stamped EARLIER than the one already on the feed. That is what
stops a source that briefly regresses (a day dropping out of VoteHub's
series, a cached older reading) from rolling the executable mark back;
same-stamp corrections still go through.

**Monotone feeds make bad perps:** a monotone non-decreasing index (the Epoch
Capabilities Index frontier was prototyped and then removed for this reason)
produces a structurally one-sided market with pinned funding and no sound
short thesis. If an ingest-only feed is ever added again, list it in
`PERP_LAUNCH_EXCLUDED_FEED_IDS` in the launch manifest; the preflight
enforces that exclusion.

Backfill scripts
(`backend/scripts/backfill-{btc,xstocks,trump-approval,votehub,fear-greed,openrouter,mnx,adjacent-msry}-oracle.ts`;
`backfill-votehub-oracle` and `backfill-openrouter-oracle` take
`--feed=<feedId>`) seed chart history before market creation. They are for
feeds with NO live market: published history is append-only and a backfill
stamps day boundaries, so on a live feed it would add a second point to every
day rather than fill a hole. The VoteHub, Fear & Greed, OpenRouter and
Adjacent MSRY scripts check this (`backfill-guard.ts`) and refuse a feed that
backs an unresolved
market unless `--force` is passed. MNX also uses the guard, with **no force
escape**, and accepts `--feed=<feedId>`.

The executable launch set, conservative initial parameters, feed-specific game
design notes, and oracle-latency risks live in
`backend/shared/src/perps/launch-manifest.ts`. Run
`backend/scripts/perp-launch-preflight.ts` at each rollout phase; the operational
sequence and rollback are in `perps-launch-runbook.md`.

**Tickers.** Every perp carries a `ticker` (`BTC`, `TRUMP`, `SPYx`): the
badge in front of its title shows it in place of the word "Perpetual", the
`/perps` hub labels rows with it, and search matches it (`data->>'ticker'`,
which is why it is stored on the contract rather than only mapped in client
code). The canonical assignment is `PERP_FEED_TICKERS` in
`common/src/perps/ticker.ts`, keyed by feed id; `create-perp` stamps it and
refuses another name for a feed listed there, the launch manifest requires an
entry for every launch feed, and the preflight fails a launch market whose
stored ticker disagrees. `backend/scripts/backfill-perp-tickers.ts` (dry-run
by default, `--apply` to write) stamps markets created before the field
existed.

### MNX marks (2-second bulk adapter)

`common/perps/mnx.ts` pins the reviewed instrument IDs, feed IDs,
display units and bounds: fifteen live instruments, plus delisted ones kept as
retired feeds so their settled markets still render. `shared/mnx.ts` reads one shared `/v0/markets`
snapshot per fast tick, with a 1.5s HTTP timeout, an in-flight guard and shared
failure backoff. This is approximately 30 requests/minute per scheduler
process (briefly 60 during deployment overlap), plus API/script reads. Tick
jitter can put two requests about one second apart. MNX's
public API reference does not state a numeric REST quota; `Retry-After` is
honored up to ten minutes (seconds or HTTP date), and ordinary errors back off to at most 72s
including jitter. Backoff logs include the next retry timestamp and are
throttled to once a minute across the bulk request. Monitor
`perps/mnx_backoff_remaining_ms` and `perps/mnx_backoff_suppressed_reads`
(the latter counts per-feed reads sharing a cached rejection). Restarting the process clears local backoff.

All feeds use `update-oracle-feeds`, `validateOraclePoint`, the per-feed
`oracle-publish:<feedId>` lock, append-only `oracle_prices`, and
`applyOraclePointToLivePerps`. HTTP happens before the transaction. Live `ts`
is Manifold's observation time; `source_ts` retains MNX's mark timestamp.
Unchanged marks get the normal half-staleness heartbeat. Raw e18 strings are
converted through decimal placement and checked against the numeric field;
raw responses are not a new database storage format. There is no MNX table,
new column, migration, or separate scheduler job.

Provider freezes, disabled/delisted or missing instruments, identity/units
changes, corrupt marks, source regressions and stale sources fail closed.
The source-age ceiling is 5 minutes, or 75 minutes for the hourly H100 index;
H100 is still polled every 2s. These are conservative source policy limits,
not measured maximum gaps. MNX's documented H100 liquidation freshness gate
is 75 minutes. Hourly candles cannot establish live mark-timestamp cadence.

`common/perps/oracle-health.ts` defines optional provider-neutral health in
existing contract JSON. `getPerpOracleFreshness` adds its check-age (5 minutes)
and source expiry to the ordinary cached-mark check. Contracts without health
retain their previous behavior. `runOracleUpdate` writes successful health and
price together under the contract lock, and returns that health for the single
quote push. A duplicate mark can refresh health without replaying liquidation,
ADL or funding. An unchanged status is persisted/pushed at most once per
minute; status/reason transitions and a near-expiry extension are immediate.
The unlocked precheck avoids taking the contract and position locks at every
flat-price tick; the engine rechecks after locking. Only unavailability is applied separately, independently per
contract, without changing its executable price. Monotonic `checkedAt` keeps a
delayed success from clearing a newer freeze. Funding checks health under the
same lock and resumes with one ordinary period, without catch-up charges.

`publish-oracle-observation.ts` throttles provider failures to WARN once a
minute per feed and ERROR under `[oracle-feeds]` once an hour after a sustained
five-minute outage, including intermittent failures with less than five
uninterrupted healthy minutes between them. Warning/page budgets survive
recovery. Configure alert auto-close longer than one hour; changing error
messages cannot defeat the throttle. Database faults and code bugs remain
immediate ERRORs; bounded database contention does not seed provider incidents.
Self-imposed contract-lock timeouts remain WARN. Ordinary tick lag escalation
and stuck-feed monitoring still apply. Admin manual price writes are disabled
for feeds requiring a provider observation.

Use `publish-mnx-now.ts` to inspect readiness or publish immediately (`--apply`);
a fresh process bypasses the scheduler's in-memory backoff. Backfill and creation
scripts are dry-run-first and environment-checked in DEV and PROD. Creation
uses the MNX manifest recommendations, the official creator as caller and
unlisted visibility; `--creator=mnx` makes the `@MNX` partner account the
owner (it must hold the backing, and the preflight accepts it as the creator
of MNX-feed markets only). Before any write the script requires the API to
advertise the creator option for every feed and agree on the owner, and it
checks each created market's `creatorId`, because an older API silently
strips the field. New markets start paused until their first atomic live
tick.
The 3× recommendation is advisory. MNX's supported leverage only lowers the
creation script's default; it is not a ceiling, so `create-perp` and
`update-perp-config` accept any leverage in the platform's (1, 100] range,
including more than MNX offers. Provider margin changes never freeze an
existing feed. MNX derivatives are the defined price target: valuation futures
are quoted in USD billions and do not assert an externally verified company
valuation; equity marks need not equal the underlying share or the venue oracle.
See [the launch runbook](../../../../perps-launch-runbook.md#mnx-rollout-dev-and-prod)
for the cohort, sources, deployment order and environment validation.

### Outbound MNX links and click tracking

`common/perps/mnx-cta.ts` owns every link that sends a reader to MNX, and
`web/components/perps/mnx-cta.tsx` renders them. `MnxTradeCta` is the call to
action — "Trade `<TICKER>` with real money" — shown below the market
description. On the /perps terminal it sits after the position panel. The chart keeps its
"Source: MNX" credit, with a compact UTC date/time and the full timestamp on
hover. The CTA is withheld for non-MNX feeds and settled markets.

The CTA wears MNX's colours, not Manifold's: their wordmark
(`web/public/mnx-logo.svg`, white, the same asset the /jobs partner block uses)
on a near-black panel, with the button inverted to white. One treatment serves
both themes, so the white wordmark never needs an inverted copy — and the panel
is `slate-950` rather than the /jobs tile's `slate-900` because dark-mode
`canvas-0` is itself roughly `slate-900`, which would leave it level with the
page instead of on top of it.

From `sm` up the card is wordmark │ pitch and instrument line │ "Trade
`<TICKER>` on MNX". A phone gets the wordmark, divider, heading and instrument
line with no separate button. The entire mobile card is a link, and an
external-link icon follows "money" in the heading. The mobile card and desktop
button share the same URL and click tracking. Text can wrap on narrow screens.
The card sits below the description, separate from the chart footnote and
trading controls.

Every one of those clicks writes a `user_events` row named **`click mnx link`**
carrying the placement (`market page cta`, `market page credit`,
`perps hub cta`, `perps hub credit`), the market in `contract_id`, and the feed
id, MNX symbol and tagged url in `data` — so click-through counts and the
identity of the clickers come from our own table rather than from MNX. Signed-out
clicks land with a null `user_id` and the device id `track()` already attaches.
The same href carries `utm_source=manifold&utm_medium=referral&utm_campaign=perps`
plus a `utm_content` built from the same placement string, so MNX's own
attribution can be reconciled with ours placement by placement.

Read it with `backend/scripts/count-mnx-clicks.ts [days] [top]` (read-only;
totals, per-placement and per-instrument breakdowns, and who clicked). Any
ad-hoc query must bound `ts` — that is the only index on `user_events`, and the
table is hundreds of millions of rows:

```postgresql
select
  data ->> 'location' as placement,
  count(*),
  count(distinct user_id)
from
  user_events
where
  name = 'click mnx link'
  and ts >= now () - interval '7 days'
group by
  1
order by
  2 desc;
```

## Scheduler

- `update-oracle-feeds.ts` fires **every 2 seconds** (croner handles
  sub-minute fine — see the existing `sports-live` job). It fetches `fast`
  feeds, validates points against the registry, writes `oracle_prices`, and
  applies `runOracleUpdate` to live perps on those feeds. `fetchObservation`
  feeds use `publish-oracle-observation.ts` to carry health with the price. Liquidation + ADL
  always run in the same transaction as the price write — never add a
  price-only update path; closes settle against the cached price.
- `update-perps.ts` runs hourly: oracle updates for `daily`-feed contracts
  (a cheap no-op for fast-feed contracts thanks to the engine's no-change
  fast path), `runFunding` for all, and stale-feed alerting for any live
  contract. The once-per-`FUNDING_PERIOD_MS` funding gate lives INSIDE
  `runFunding`, under the advisory lock, so overlapping ticks can't
  double-fund.
- `update-trump-approval.ts` polls VoteHub every 5 minutes and publishes
  the Trump average on change plus a 12h heartbeat, under `[trump-approval]`.
- `update-votehub-averages.ts` does the same for the other VoteHub specs
  (Vance favorability, the generic-ballot feeds), every 5 minutes offset two
  minutes from the Trump job, each spec published independently, under
  `[votehub]`. A spec whose registry entry carries a `lifecycle` (retired, or
  awaiting its source) is skipped silently before any request.
- `update-fear-greed.ts` polls Alternative.me every 5 minutes and publishes
  on change plus a heartbeat, under `[fear-greed]`. The index itself steps
  once a day around 00:00 UTC.
- `update-openrouter-share.ts` polls hourly and publishes the open-weight,
  Anthropic-share and Chinese-lab-share feeds from ONE fetch, each under its
  own per-feed advisory lock (lock → reread → validate → insert, then apply
  outside the transaction) so one refusing never withholds the others, under
  `[openrouter]`. OpenRouter currently returns complete UTC
  days, so most hourly observations repeat the same underlying value; a fresh
  timestamp proves job liveness but does not create intraday price discovery.

The slow-feed jobs share `daily-feed-failure.ts`: a failed attempt is a
throttled WARN until the feed has gone 20h without a point, then every
failure is an ERROR (a feed that has never published is an ERROR too, but
throttled to one an hour).

Feed-health alerts are `log.error` lines prefixed `[oracle-feeds]` /
`[update-perps]`, and the publisher jobs page under `[trump-approval]`,
`[votehub]`, `[fear-greed]` and `[openrouter]` — wire GCP log-based alerting
to all of those.

**Feed lifecycle.** An `OracleFeedDef` may carry `lifecycle: { phase:
'retired' | 'awaiting-source', ... }`. Either phase takes the feed out of the
oracle tick and the daily staleness probe (`update-oracle-feeds`), out of the
publishers (`publishVoteHubPoint` returns `inactive` before any request), and
out of `create-perp`; `marketCreationEnabled` must be false and the launch
manifest check enforces that the feed sits in `PERP_LAUNCH_RETIRED_MARKETS`
or `PERP_LAUNCH_PENDING_MARKETS` to match. Retire a cycle-bound feed once its
series has ended and its market is settled — the 2026 generic ballot paged
the `[oracle-feeds]` dead-man hourly and logged an ERROR every five minutes
for two days after its settlement because nothing told the scheduler the
series was finished. Register a feed ahead of its provider as
`awaiting-source` so its reviewed settings live in the codebase without a
never-published feed alerting hourly. Its `oracle_prices` history and its
`common` ticker / attribution / display entries stay, because the settled
market's page still renders them.

Trading and closes share `getOracleFreshness` from
`common/src/perps/oracle.ts`. A stale price, missing timestamp, or invalid
freshness limit pauses both paths until a valid update arrives; the market page
uses the same predicate to show the pause and disable open/close actions.

The API reads `PERP_TRADING_MODE` on each request:

- `enabled` permits creation, opens, adds, flips, and closes;
- `reduce-only` blocks creation and exposure increases while preserving closes;
- `halted` blocks all user-initiated PERP trading, including closes.

These gate submission only: orders already queued still execute at their next
eligible observation. Drain them with `refund-pending-perp-orders.ts` (see
"Next-price market orders").

An absent value is `enabled` only when the compiled `PERPS_ENABLED` switch is
true. A false compiled switch cannot be overridden at runtime and remains at
least `reduce-only`; `halted` can tighten it further. An invalid value fails
closed as `halted`. Changing a deployed service's environment requires rolling
its instances. Liquidation, funding, and resolution deliberately remain active
in both incident modes. Use `reduce-only` for ordinary incidents and stale
feeds; use `halted` before investigating a known-corrupt but still-fresh cached
point, because unlisting alone does not block direct API calls.

Oracle rows distinguish the feed-effective `ts`, optional provider
`source_ts`, and immutable Manifold `published_at`. PERP events similarly
distinguish their effective/oracle `ts` from `applied_ts`, the time Manifold
applied the accounting transition. Period metrics use publication/application
time to avoid assigning delayed source data to an earlier reporting period.

## Period metrics

`common/src/perps/metric-periods.ts` is the pure accounting implementation.
For each day/week/month boundary it reverses at most 30 days of events and
calculates:

`period P&L = current value + realized payouts - boundary value - new margin`

The replay covers adds at weighted entry prices, funding, flips, liquidation,
partial and terminal ADL, and settlement. It fails closed on missing prices or
inconsistent history. `profitPercent` divides by boundary value plus new
margin; it is a sorting/reporting return, not a time-weighted return across
capital recycling.

The database event and oracle histories are immutable because changing either
would rewrite reported returns. Legacy rows receive the only defensible
timestamp backfill (`ts`); launch markets must be recreated after the migration
for reliable application/publication timestamps from inception.

Boundary value uses the newest feed-effective oracle point that Manifold had
published by the cutoff; current value uses the contract's cached oracle mark.
The boundary rule is deterministic, but it is not a claim that every contract
had already applied that point: feed publication and per-contract fan-out are
separate transactions and one contract can briefly lag or fail. If reporting
ever needs the historically executable contract price instead, persist
per-contract oracle-application history and value from that record.

## League seasons

From `FIRST_SEASON_WITH_PERP_PROFIT` in `common/src/leagues.ts` (season 44,
December 2026), the `perp_profit` score component measures each
public, ranked mana PERP position's P&L over the season, using
`calculatePerpProfitSince` — the period identity above with the season start
as the boundary. A position carried into a season therefore counts only for
how its value moved after the boundary, so no mana is scored in two seasons.
The gate is the season number, never the deploy time: a season that started
under the old rule is never rescored, and past seasons carry no entry.

Hourly funding is most of a season's event rows. Both bases preserve entry
price, and notional transfers also preserve size, so
`season-profit.ts` collapses each run of funding rows between two other events
into one row in SQL. Funding runs split at season end. A pair whose history cannot be
replayed keeps its user's last written total and logs under `update-league`
while the season is active. At rollover the scorer reverses any later
events and values the closing position at the published boundary mark. An
incomplete final replay stops payout so the rollover can be retried.

Trading an eligible PERP during December or holding one at the December close
counts as activity for January 2027 placement. Each later rollover uses the
same rule for the season that just ended. Eligible bots participate in Silicon.

## Integration points (grep for these to find everything)

- `outcomeType === 'PERP'` — UI switch branches.
- `contract.mechanism === 'perp'` — backend branches.
- `PERPS_ENABLED` / `PERP_TRADING_MODE` — compiled default and API incident
  control.

The touched files outside this folder are:

- `common/src/contract.ts` — adds the `PERP` outcome and `perp` mechanism.
- `common/src/api/{schema,market-types}.ts` — registers perp endpoints.
- `common/src/calculate-metrics.ts` — pass-through branch (engine is authoritative).
- `common/src/user-notification-preferences.ts`, `notification.ts` — new notif types.
- `backend/api/src/{resolve-market,unresolve}.ts` — perp resolve/block unresolve.
- `backend/api/src/{get-market-loan-max,get-free-loan-available,claim-free-loan,request-loan,get-next-loan-amount}.ts`
  — exclude perps from loans.
- `backend/shared/src/update-user-portfolio-histories-core.ts` — perp PnL branch.
- `backend/shared/src/update-user-metric-periods.ts` — event-based PERP day/week/month
  replay and race-safe `from` updates.
- `backend/shared/src/send-market-movement-notifications.ts` — exclude perps.
- `backend/shared/src/importance-score.ts` — perp scoring branch.
- `backend/scheduler/src/jobs/index.ts`, `update-perps.ts` — schedule wiring.
- `backend/scheduler/src/jobs/update-league.ts`,
  `backend/shared/src/generate-leagues.ts` — league scoring from
  `FIRST_SEASON_WITH_PERP_PROFIT` (see "League seasons").
- `web/components/contract/{contract-overview,contracts-table,feed-contract-card}.tsx`,
  `web/components/perps/*`, `web/components/search.tsx`,
  `web/pages/admin/create-perp.tsx` — frontend surface.

PERPs participate in ordinary importance/freshness ranking through committed
24-hour margin volume and distinct recent traders. Daily-movers ranking uses
the absolute 24-hour oracle log return, which is comparable across feeds with
different units. Funding imbalance is not treated as movement, so a flat,
one-sided market does not remain artificially elevated.

## Removal checklist

1. Set `PERP_TRADING_MODE=reduce-only` and roll API instances to reject new
   trades; use `halted` if closes must also stop.
2. Resolve all remaining perp contracts (creator / mod flow settles at oracle).
3. Delete this folder, `common/src/perps/`, `web/components/perps/`,
   `web/pages/admin/create-perp.tsx`.
4. Remove the integration branches listed above (each is flagged with
   `PERP` / `'perp'` for easy grep).
5. Drop the tables created by `backend/supabase/migrations/2026042201_add_perps.sql`:
   `oracle_prices`, `contract_perp_positions`, `contract_perp_events`,
   `contract_perp_funding_events`.
