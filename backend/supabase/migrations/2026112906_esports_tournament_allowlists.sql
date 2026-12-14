alter table public.sports_creation_settings
add column if not exists esports_tournaments text[] check (
  esports_tournaments is null
  or (
    scope in ('cs', 'dota', 'lol', 'valorant')
    and cardinality(esports_tournaments) <= 32
    and array_position(esports_tournaments, null) is null
  )
);
