-- A typo in a league's starting ante must not open markets with a huge house
-- stake. Matches MAX_SPORTS_BASE_ANTE in common/src/bdl/major-leagues.ts.
alter table public.sports_creation_settings
add constraint sports_creation_settings_base_ante_max check (
  base_ante is null
  or base_ante <= 10000
);
