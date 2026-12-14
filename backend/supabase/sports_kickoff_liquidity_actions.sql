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
