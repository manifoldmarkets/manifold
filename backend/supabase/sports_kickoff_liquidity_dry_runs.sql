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
