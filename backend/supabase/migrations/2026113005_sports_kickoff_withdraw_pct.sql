-- Withdraw at kickoff, set per league in Sports Admin next to the ante: the
-- share, in whole percent, of a market's opening house ante that the kickoff
-- liquidity job takes back 2 minutes before kickoff. 0 is off. Only league
-- rows use it; the shared wave and global budget rows always keep 0.
alter table public.sports_creation_settings
add column if not exists kickoff_withdraw_pct integer not null default 0 check (kickoff_withdraw_pct between 0 and 100);

alter table public.sports_creation_settings
drop constraint if exists sports_creation_settings_kickoff_withdraw_pct_scope,
add constraint sports_creation_settings_kickoff_withdraw_pct_scope check (
  kickoff_withdraw_pct = 0
  or scope not in ('wave:1', 'wave:2', 'wave:3', 'wave:4', 'global')
);
