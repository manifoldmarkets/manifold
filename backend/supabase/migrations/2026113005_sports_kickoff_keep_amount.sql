-- Altering sports_creation_settings locks it, and creation reads it in its
-- funding transactions. Fail fast rather than queue them.
set lock_timeout = '5s';

-- Left at kickoff, set per league in Sports Admin next to the ante: two
-- minutes before kickoff the kickoff liquidity job withdraws a market's
-- liquidity down to a worst-case payout of this many mana (everyone gets
-- their share back). Null is off, the default; 0 takes as much as the pools
-- allow. Only league rows may set it; the shared wave and global budget
-- rows stay null. Idempotent.
-- Rewritten in place before any real database ran it: one that ran its
-- earlier draft keeps that draft's kickoff_withdraw_pct column, which
-- nothing reads.
alter table public.sports_creation_settings
add column if not exists kickoff_keep_amount integer;

alter table public.sports_creation_settings
drop constraint if exists sports_creation_settings_kickoff_keep_amount,
add constraint sports_creation_settings_kickoff_keep_amount check (
  kickoff_keep_amount is null
  or kickoff_keep_amount between 0 and 2147483647
),
drop constraint if exists sports_creation_settings_kickoff_keep_amount_scope,
add constraint sports_creation_settings_kickoff_keep_amount_scope check (
  kickoff_keep_amount is null
  or scope not in ('wave:1', 'wave:2', 'wave:3', 'wave:4', 'global')
);

reset lock_timeout;
