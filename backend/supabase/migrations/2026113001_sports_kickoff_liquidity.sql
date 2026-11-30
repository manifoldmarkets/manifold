-- Kickoff liquidity for @ManifoldSports game markets (job
-- sports-kickoff-liquidity; rules in common/src/sports-kickoff-liquidity.ts).
-- The live plan: one row per market, action and sequence. withdraw takes a
-- market down at kickoff: every provider's pending liquidity back to them,
-- then the pools down to the target, by LP units. A follow-up withdrawal
-- takes the next seq. ante is the dry-run plan's hypothetical Ṁ1k, the
-- second half of a Ṁ2k ante; the live plan never writes one, since creation
-- makes the real ante.
-- The withdrawal runs at the kickoff seeded when the rows were planned,
-- never later, and a postponement doesn't re-fund a market, so v1 has one
-- funding cycle per market, cycle 1; the column stays for a later
-- re-funding policy. Dry runs never change these rows
-- (sports_kickoff_liquidity_dry_runs).
create table if not exists
  sports_kickoff_liquidity_actions (
    id bigint primary key generated always as identity not null,
    contract_id text not null references contracts (id),
    action text not null check (action in ('ante', 'withdraw')),
    cycle integer not null default 1 check (cycle >= 1),
    seq integer not null default 1 check (
      seq >= 1
      and (
        action = 'withdraw'
        or seq = 1
      )
    ),
    state text not null default 'planned' check (
      state in (
        'planned',
        'failed',
        'done',
        'retained',
        'skipped',
        'needs_attention'
      )
    ),
    kickoff_time timestamptz not null,
    due_time timestamptz not null,
    -- Nothing is retried after this: the withdrawal's due time for an ante,
    -- the market's close for a withdrawal.
    give_up_time timestamptz not null,
    -- Set on a funded withdrawal when the provider shows the game started,
    -- moved earlier or gone, or by a person through the script: due at once,
    -- whatever kickoff the market still stores.
    emergency_reason text,
    emergency_observed_time timestamptz,
    emergency_detail jsonb,
    attempts integer not null default 0,
    -- A failing ante isn't retried before this (backoff); withdrawals don't
    -- back off.
    next_attempt_time timestamptz,
    -- 'kickoff:<contract id>:<action>:<cycle>:<seq>', written on every
    -- provision and txn the action makes (data.kickoffActionKey).
    idempotency_key text not null unique,
    planned_amount numeric check (planned_amount >= 0),
    -- The plan's inputs and outputs when the row was last scheduled.
    plan jsonb not null default '{}'::jsonb,
    -- The complete result, written in the transaction that moved the mana.
    result jsonb,
    last_error text,
    created_time timestamptz not null default now(),
    updated_time timestamptz not null default now(),
    finished_time timestamptz,
    unique (contract_id, action, cycle, seq)
  );

create index if not exists sports_kickoff_liquidity_actions_due on sports_kickoff_liquidity_actions (due_time)
where
  state in ('planned', 'failed');

create index if not exists sports_kickoff_liquidity_actions_kickoff on sports_kickoff_liquidity_actions (kickoff_time desc);

-- The scheduler writes, the API reads for /admin/sports.
alter table sports_kickoff_liquidity_actions enable row level security;

-- Dry runs: a plan of their own, never a change to a live row. The same
-- columns, checks, states and rules as the live plan, keys 'dry-run:…' that
-- never reach the ledger. A dry-run withdrawal counts as funded when its
-- dry-run ante is done, or the real market already holds the budget, and
-- done means the step was applied to the carried market below, never to
-- mana.
create table if not exists
  sports_kickoff_liquidity_dry_runs (
    like sports_kickoff_liquidity_actions including all
  );

alter table sports_kickoff_liquidity_dry_runs enable row level security;

-- Each dry-run game's carried market: pools and p per answer, the provisions
-- (the real ante and the hypothetical one, with the units each holds) and
-- the hypothetical cash, the dry run's change to @ManifoldSports's balance.
-- A dry-run step locks the row and rewrites it in the transaction that marks
-- the step done.
create table if not exists
  sports_kickoff_liquidity_carried (
    contract_id text primary key references contracts (id),
    hypothetical jsonb not null,
    updated_time timestamptz not null default now()
  );

alter table sports_kickoff_liquidity_carried enable row level security;

-- The switch, set on /admin/sports. target is 'global', 'competition:<id>'
-- or 'game:<contract id>'. A missing global or competition row is 'off'; a
-- game row only ever lowers a game's mode. A game's mode is the lowest of the
-- code's cap and its rows ('off' < 'dry-run' < 'drain' < 'live'), and a row's
-- 'live' holds only for kickoffs in [live_from, live_until) when those are
-- set, reading as 'dry-run' outside them. While LP_UNITS_ENABLED or
-- LINKED_MULTI_POOL_WITHDRAWAL_ENABLED is off in the build, no market is
-- funded and live withdrawals are held, whatever these rows say.
create table if not exists
  sports_kickoff_liquidity_modes (
    target text primary key,
    mode text not null check (mode in ('off', 'dry-run', 'drain', 'live')),
    live_from timestamptz,
    live_until timestamptz,
    updated_by text not null references users (id),
    updated_time timestamptz not null default now()
  );

alter table sports_kickoff_liquidity_modes enable row level security;

-- The ledger rows an action wrote, found by key (Q3, Q3b, Q3c, Q4) are
-- indexed by 2026113002_contract_liquidity_kickoff_action_key.sql and
-- 2026113003_txns_kickoff_action_key.sql, each built concurrently on its own
-- outside a transaction, since txns is large.

-- The kickoff liquidity job's last heartbeat, for /admin/sports: the line it
-- logged, its build's two liquidity code switches and the global mode it
-- read. One row per scheduler ('scheduler').
create table if not exists
  sports_kickoff_liquidity_heartbeat (
    id text primary key,
    line text not null,
    switches jsonb not null,
    mode text not null,
    updated_time timestamptz not null default now()
  );

alter table sports_kickoff_liquidity_heartbeat enable row level security;
