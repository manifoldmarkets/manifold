# Free membership days

A reward calls `grantMembershipDays` with a stable user, source and source ID. The private `membership_grants` ledger keeps that receipt after use. Replaying a source returns the original grant. Admin callers supply a stable `key` of 1–100 characters for each award and reuse it on retries. `grantMembershipDays` takes the user's `betsQueue` slot, so call it before entering that slot, never from inside it. A caller can pass a `precondition`. It runs inside the grant's transaction, after the lookup of an existing grant and before anything is written. If it returns false, no grant is made, nothing is written and the outcome is `ineligible`. Trophy prizes use it to check the account again.

## Applying days

A current mana membership, or one with automatic renewal still on, receives extra time immediately. The grant uses the monthly prices in `SUPPORTER_TIERS`. Multiply the remaining grant milliseconds by the grant tier price, divide by the paid tier price and round down once per grant. Three Pro days add 15 Plus days. Twenty-four Plus days add 4.8 Pro days. A conversion smaller than one millisecond stays banked, as does a grant behind a membership with no expiry.

The grant transaction locks the supporter row and held grants. It processes banked days highest tier first, then oldest. An extension moves the expiry forward from its exact previous value, including when a renewal is overdue. It preserves automatic renewal. A renewal still due after the extension charges as usual. Tier changes credit unused time at the paid tier's price. Both checkout screens and the API multiply the remaining milliseconds by the monthly price and divide by 30 days in milliseconds using integer arithmetic. For example, 4.8 Pro days credit exactly M400.

Each `applied` grant records its application time, paid tier, milliseconds added and the old and new expiries in `applied_time`, `applied_tier`, `applied_ms`, `applied_from` and `applied_to`. Only a banked grant can extend a row. The receipt keeps the original award in `granted_ms` and the free time available at application in `duration_ms`. Trophy grants bypass the 30-day holding cap. Other grants count banked time and the unspent portion of a running grant toward the cap. The note records any reduction.

Without a current or renewing paid row, free days run one grant at a time. A lapsed, non-renewing row can be replaced. A running grant owns the supporter row, with its ID in `metadata.membershipGrantId`, its end date as the expiry and automatic renewal off. Only legacy grants restore `paused_paid`. New grants never pause paid time.

A membership purchase ends a running grant and returns its unserved milliseconds to the bank. For a legacy `paused_paid` row, checkout restores the stored expiry, even when overdue, and skips renewal. It credits only the unused time at that expiry. The scheduler and administrative rollback still settle due renewals. Both web confirmations send the displayed price after credit as `expectedPrice`. A higher price requires a new confirmation.

After pricing, checkout applies banked days to the purchased tier, including on a fully credited change. A refusal rolls back the entire membership purchase, including any legacy restoration, grant changes and inbox notices. Ordinary shop discounts and freeze limits still use the active tier.

Every two minutes the main scheduler settles expired grants and checks the bank for free starts and paid extensions. Checkout and the owner's grant view also settle expired grants. Turning off `MEMBERSHIP_GRANTS` pauses both free starts and extensions until the switch is on again. The owner view exposes this as `startsDisabled`. Purchases still work and unused days stay saved. Paid renewals continue.

## Notices and reporting

An extension notice gives the total added and the new renewal or end date. If renewal is still overdue, the notice says so. Trophy settlement batches the account's parts. The grants sweep checks `pending_membership_extensions` for applied grants missing a `sub-extended-<grant ID>` receipt in `membership_notice_deliveries`. It retries failed batches independently of pending trophy prizes. Superseded additions get a receipt and a notice without a stale renewal date. Opted-out extensions get a receipt only. The membership page shows remaining free time and up to ten recent additions.

The expiry job checks active free grants with up to three days left. A short grant checks for a notice at activation, and a restored paid membership checks when it resumes. A same-tier free handoff skips the warning. Inbox rows and delivery receipts commit together. Broadcasts and mobile pushes follow commit and use membership notification preferences.

Each membership debit creates a `membership_payments` row. A fully credited tier change records M0 with `shop-order:<id>` as its external ID. Only positive payments count toward sales and the Member milestone. A manual same-tier renewal keeps the original `granted_time` for membership continuity. Its purchased period starts at the existing expiry and ends one purchased month later, before new extensions.

Daily subscriber counts combine payment periods and applied intervals. Each later purchase cuts earlier coverage off at the start of its period, even if the old tier had time scheduled further ahead. Counts use distinct users per tier and overall per Pacific day. `freeDayMembers` counts current free rows and `freeDaysAdded` reports the paid-tier days added during the requested period.

## Test coverage

The PGlite regressions run on one connection and use one process's `betsQueue`. They check duplicate sources, retry rollback, notice deduplication and purchased-period lengths. Cross-process locking between checkout, the sweep and grant issuance remains untested. That requires independent PostgreSQL connections.

## Deployment

1. Apply the grant and trophy migrations, including `2026112503_membership_grants.sql` and `2026112801_trophy_prizes.sql`, before the payments schema. Production needs these prerequisites even if dev already has them.
2. Apply `2026121410_membership_payments.sql` and commit it separately. This releases the foreign-key lock on `users` before the history scan. The temporary insert trigger fills in omitted `granted_ms` for old writers. A later cleanup migration can remove it once all instances have upgraded.
3. Run `2026121411_membership_payments_backfill.sql` in its own transaction to populate history before the API starts reading it. It reconstructs each user's purchases in charge order, including stacked months and tier changes. The latest matching paid entitlement can lengthen the final period.
4. Deploy the API and main scheduler. Once all old writers have stopped, **rerun only `2026121411_membership_payments_backfill.sql`** to catch rollout-period charges. Unique external IDs preserve existing receipts. Deploy the web client after the API.

Both files use a five-second lock timeout. If a lock times out, retry that file once the conflicting lock clears. Issue the first grant only after **every API instance runs the grant-aware version**. An older checkout can credit and delete a grant-owned supporter row. Private tables use RLS. The migrations revoke access to the private tables, sequences and pending-notice view from `anon` and `authenticated`. The read endpoint returns the owner's view and the grant endpoint requires an admin ID.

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
