# Free membership days

A standalone award calls `grantMembershipDays` with a stable user, source and source ID. The private `membership_grants` ledger keeps that receipt after use. Replaying a source returns the original grant. Admin callers supply a stable `key` of 1–100 characters for each award and reuse it on retries. `grantMembershipDays` takes the user's `betsQueue` slot, so call it before entering that slot, never from inside it. A caller can pass a `precondition`. It runs inside the grant's transaction, after the lookup of an existing grant and before anything is written. If it returns false, no grant is made, nothing is written and the outcome is `ineligible`. Trophy claims use a separate batch transaction. After entering the same queue they lock the supporter rows and pending prizes, recheck standing and insert every eligible part before calling `advanceGrants` once. Each part has its own source ID and rounds down separately. The grant receipts, paid expiry and trophy outcomes commit together. A retry repeats the entire batch.

## Applying days

The account can have one paid supporter row and one free row at the same time. Only the free row has `metadata.membershipGrantId`. A current mana membership or one awaiting automatic renewal owns the paid row. For checkout and the Member prize, `getActivePaidSupporterEntitlement` requires enabled paid access now. Automatic renewals qualify for 25 hours after expiry, up to but excluding that boundary. Beyond it a new purchase is allowed and the Member reward waits. Previews recheck pending Member rewards at the preview time and use the current paid tier. A held Member reward cannot delay another prize. The benefits comparison highlights the highest active tier, including free days. Billing uses the paid tier. `planMembershipBenefit` compares the grant with that plan, even when another free tier is active.

| Grant tier   | Effect                                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Higher       | Run at face duration as an upgrade. Three Pro days on Plus give three days of Pro. Paid Plus time elapses and renews normally underneath. |
| Same         | Add the duration to the paid expiry immediately.                                                                                          |
| Lower        | Add equivalent time at the paid price immediately. Three Pro days on Premium add 18 hours. Twenty-four Plus days on Pro add 4.8 days.     |
| No paid plan | Run as a free membership.                                                                                                                 |

Extension arithmetic uses the monthly prices in `SUPPORTER_TIERS`. Multiply the remaining grant milliseconds by the grant tier price, divide by the paid tier price and round down once per grant. A conversion smaller than one millisecond stays banked. A paid row without an expiry can receive upgrades but cannot take an extension.

The grant transaction locks all supporter rows and held grants. It processes banked days highest tier first, then oldest. An active free row keeps its place until it ends. Other starts wait. Extensions still apply immediately, including on the same pass that starts an upgrade. An extension moves the expiry forward from its exact previous value, including when a renewal is overdue. It preserves automatic renewal. A renewal still due after the extension charges as usual. Tier changes credit unused time at the paid tier's price. The web and API multiply the remaining milliseconds by the monthly price and divide by 30 days in milliseconds using integer arithmetic. For example, 4.8 Pro days credit exactly M400.

Each `applied` grant records its application time, paid tier, milliseconds added and the old and new expiries in `applied_time`, `applied_tier`, `applied_ms`, `applied_from` and `applied_to`. Only a banked grant can extend a row. The receipt keeps the original award in `granted_ms` and the free time available at application in `duration_ms`. Trophy grants bypass the 30-day holding cap. Other grants count banked time and the unspent portion of a running grant toward the cap. The note records any reduction.

Cancellation turns off only the paid row's renewal. After the 25-hour access grace period, the shop card shows the overdue renewal and links to `/membership` through **Manage**. The membership page offers **Cancel** with confirmation alongside a fresh purchase. A paid lapse or failed renewal leaves the free row running to its original expiry. At that point the next grant can replace a lapsed, non-renewing paid row. Every free row has automatic renewal off. Ending an upgrade removes only its own row. Only legacy grants restore `paused_paid`. New grants never pause paid time.

A membership purchase ends a running grant and returns its unserved milliseconds to the bank. For a legacy `paused_paid` row, checkout restores the stored expiry, even when overdue, and skips renewal. It credits only the unused time at that expiry. The scheduler and administrative rollback still settle due renewals. Membership checkout waits for the owner's grant view so the quote includes paused paid time. A failed read offers **Try again**.

The confirmation explains that the old paid tier ends immediately and shows any excess credit that will be lost. For example, 15 unused Pro days are worth M1,250. Switching to Plus uses M500 and forfeits M750, even during a free Premium upgrade.

The web sends the displayed amount due as `expectedPrice` and the forfeited amount as `expectedLostCredit`, including zero. Membership checkout returns HTTP 409 with the current `price` and `lostCredit` if the price changes in either direction or forfeiture increases. The buyer must confirm again. A change to the paid tier or expiry invalidates a revised quote. Older clients can omit `expectedLostCredit`. Merch and other shop items still accept a lower price.

After pricing, checkout records the paid period and re-evaluates the bank against the purchased tier, including on a fully credited change. Remaining higher days can restart as an upgrade. Equal or lower days extend the new expiry. A refusal rolls back the entire membership purchase, including any legacy restoration, grant changes and inbox notices. Ordinary shop discounts and freeze limits still use the highest active tier.

Every two minutes the main scheduler settles expired grants and selects users whose bank has a start or extension ready. Free starts and higher upgrades require a free slot. Extensions need a finite expiry and at least one millisecond after conversion. A permanent paid membership can still take a higher upgrade. Checkout and the owner's grant view also settle expired grants. Turning off `MEMBERSHIP_GRANTS` pauses both free starts and extensions until the switch is on again. The owner view exposes this as `startsDisabled`. Purchases still work and unused days stay saved. Paid renewals continue.

## Notices and reporting

Settlement sends notices after the full account batch commits. An extension notice totals the recorded `applied_ms` for that paid tier and gives the current renewal or end date. If renewal is still overdue, the notice says so. A superseded addition gets a receipt and a notice without a stale date. The membership page shows remaining free time and up to ten recent additions.

An upgrade records its first start in `upgraded_time` and its paid tier in `upgraded_from` during activation, including quiet starts. The start notice and membership panel describe what follows the upgrade. If the paid plan expires by the end of the upgrade, they say “if it renews” without a charge date. The daily renewal job can run the next day. A cancelled plan that ends first has no promised return. A paid lapse cannot erase the notice obligation. If the grant has already ended or been converted, recovery reports when the upgrade started.

The scheduler retries missing notices through `pending_membership_extensions` and `pending_membership_upgrades`. Both the account scan and the per-grant reads wait ten minutes. The first delivery keys are `sub-extended-<grant ID>` and `sub-upgraded-<grant ID>`. The upgrade receipt and `announced_upgrade_end` commit together, including on opt-out. When checkout moves an upgrade behind other days, its next start sends one correction with the new end timestamp appended to the key. A restart at the same expiry sends nothing. The original upgrade fields stay intact.

The expiry job checks active free grants with up to three days left. An upgrade's start notice covers this warning for that grant ID, even if the paid plan has lapsed or delivery is still pending. Other short grants check at activation, and a restored paid membership checks when it resumes. A same-tier free handoff skips the warning. Inbox rows and delivery receipts commit together. Broadcasts and mobile pushes follow commit and use membership notification preferences.

Each membership debit creates a `membership_payments` row. A fully credited tier change records M0 with `shop-order:<id>` as its external ID. Only positive payments count toward sales. The Member trophy counts paid time on both rails, including M0 changes funded by credit. A manual same-tier renewal keeps the original `granted_time` for membership continuity. Its purchased period starts at the existing expiry and ends one purchased month later, before new extensions.

Daily subscriber counts combine payment periods and applied intervals. Each later purchase cuts earlier coverage off at the start of its period, even if the old tier had time scheduled further ahead. Counts use distinct users per tier and overall per Pacific day. `freeDayMembers` counts current free rows and `freeDaysAdded` reports the paid-tier days added during the requested period. An account paying for Plus with a Pro upgrade counts as one paid Plus subscriber and one free-day member. The Pro interval creates no paid Pro coverage, payment or extension.

## Supporter row audit

- `supabase/entitlements`, `supabase/membership-grants`, `membership-grants`, `membership-grant-start`, the owner/admin endpoints and the rollback script distinguish paid, free and legacy ownership. The ledger's partial unique index still permits only one active grant.
- `shop-checkout`, `shop-purchase`, `shop-cancel-subscription`, `membership-renewal`, `membership-payments`, the payment backfill, `trophy-prizes` and `get-shop-stats` use paid time for billing, Member and paid coverage. Shop reset excludes all supporter IDs. Toggle and metadata rules exclude membership items.
- The scheduler's grant, renewal, expiry and trophy settlement jobs, `membership-expiry-notice`, the internal broadcast and websocket refresh paths were checked for both rows. Membership and shop pages, their tier selectors, subscribe buttons and confirmations use the paid entitlement for management. The owner's grants panel shows free access separately.
- `supporter-config`, `supporter`, shop items, the user endpoint, creator bets, quests, streaks, referrals, loans, membership access gates, social posts and merch pricing continue to use all active rows for benefits. The trophy chip, Collect button and claim dialog use the shared prize logic described in [Trophies](trophies/README.md).

## Test coverage

The PGlite regressions run on one connection and use one process's `betsQueue`. They check duplicate sources, upgrade starts and chaining, concurrent paid coverage, cancellation and renewal outcomes, checkout in each price direction, retry rollback, notice deduplication and purchased-period lengths. A forced serialization failure on the second trophy extension verifies that the retry commits both grants and both reward outcomes with the same transaction ID. The overdue renewal then sees the full extension. Migration tests inspect granted relation locks before commit, without filtering on PGlite's null lock PID. They verify the schema transaction takes the foreign-key lock on `users` and the backfill reads history without that lock. Cross-process locking between checkout, the sweep and grant issuance remains untested. That requires independent PostgreSQL connections.

## Deployment

The two-row change needs the upgrade notice migration below. For an upgrade from the single-row release, disable starts using the rollback switch below until every API and scheduler instance can read two rows. Existing applied extensions keep their recorded values.

1. Apply the grant and trophy migrations, including `2026112503_membership_grants.sql` and `2026112801_trophy_prizes.sql`, before the payments schema. Production needs these prerequisites even if dev already has them.
2. Apply `2026121410_membership_payments.sql` and commit it separately. This releases the foreign-key lock on `users` before the history scan. The temporary insert trigger fills in omitted `granted_ms` for old writers. A later cleanup migration can remove it once all instances have upgraded.
3. Run `2026121411_membership_payments_backfill.sql` in its own transaction before the API starts reading history. It merges positive membership debits with completed M0 membership orders without a transaction. Each such order starts a new period at the order time with kind `change` and ID `shop-order:<id>`. For a stacked renewal, the backfill advances the previous expiry through any extensions applied to that tier between charges. The next 30 paid days start after those free days. The latest matching paid entitlement can lengthen the final period only after subtracting its grant intervals (`applied_to - applied_from`) applied since the purchase. Both passes preserve existing receipts.
4. Apply `2026121412_membership_upgrade_notices.sql` before any upgrade-aware writer goes live. It adds the durable upgrade fields, partial index and private recovery view.
5. Deploy the API and main scheduler. Once all old writers have stopped, **rerun only `2026121411_membership_payments_backfill.sql`** to catch rollout-period charges. Unique external IDs preserve existing receipts. Deploy the web client after the API.

The payments and upgrade notice migrations use a five-second lock timeout. If a lock times out, retry that file once the conflicting lock clears. Issue the first grant only after **every API instance runs the grant-aware version**. An older checkout can credit and delete a grant-owned supporter row. Private tables use RLS. The migrations revoke access to the private tables, sequences and pending-notice views from `anon` and `authenticated`. The read endpoint returns the owner's view and the grant endpoint requires an admin ID.

## Rollback

Before rolling back the API, pause starts and extensions across all grant-aware services with one SQL statement. The migration seeds the switch as enabled. A missing row also enables starts.

```sql
insert into
  system_trading_status (token, status)
values
  ('MEMBERSHIP_GRANTS', false) on conflict (token) do
update
set
  status = excluded.status;
```

The database switch takes effect without a deploy. New awards stay banked, and active grants can still end and restore paid access. From the repository root, preview the rollback and then apply it. Apply requires the switch row to be present and false.

```sh
yarn --cwd=backend/scripts ts-node end-active-membership-grants.ts
yarn --cwd=backend/scripts ts-node end-active-membership-grants.ts --apply
```

The preview prints the unserved milliseconds for each active grant. Apply restores the paid row and re-banks any unserved time on the original receipt in one transaction. After it verifies zero active grants, roll back the API. Leave starts paused until every API and main scheduler instance supports grants again. Run the same SQL statement with `true` to resume starts and extensions.

A fully capped award persists a zero-duration used receipt, so replaying its source returns the same award.
