-- A league owns its opening ante and daily cap; all leagues in a wave share
-- one monthly cap, and all waves share the same outstanding-ante ceiling.
create table if not exists
  public.sports_creation_settings (
    scope text primary key,
    ante_cap integer check (ante_cap >= 0),
    enabled boolean not null default false,
    base_ante integer,
    starts_on date,
    group_slugs text[],
    esports_tournaments text[] check (
      esports_tournaments is null
      or (
        scope in ('cs', 'dota', 'lol', 'valorant')
        and cardinality(esports_tournaments) <= 32
        and array_position(esports_tournaments, null) is null
      )
    ),
    -- Left at kickoff (2026113005): the worst case the kickoff liquidity job
    -- withdraws a market down to; null is off. League rows only.
    kickoff_keep_amount integer,
    updated_by text not null,
    updated_at timestamptz not null default now(),
    constraint sports_creation_settings_kickoff_keep_amount check (
      kickoff_keep_amount is null
      or kickoff_keep_amount between 0 and 2147483647
    ),
    constraint sports_creation_settings_kickoff_keep_amount_scope check (
      kickoff_keep_amount is null
      or scope not in ('wave:1', 'wave:2', 'wave:3', 'wave:4', 'global')
    ),
    -- A typo in a league's starting ante must not open markets with a huge
    -- house stake (2026112907; MAX_SPORTS_BASE_ANTE).
    constraint sports_creation_settings_base_ante_max check (
      base_ante is null
      or base_ante <= 10000
    ),
    check (
      (
        scope <> 'global'
        and length(scope) <= 64
        and scope collate "C" ~ '^[A-Za-z0-9][A-Za-z0-9/_-]*$'
        and base_ante is not null
        and base_ante > 0
        and starts_on is not null
        and isfinite(starts_on)
        and group_slugs is not null
        and cardinality(group_slugs) <= 8
        and group_slugs = string_to_array(array_to_string(group_slugs, ','), ',')
        and array_to_string(group_slugs, ',') ~ '^[a-z0-9-]+(,[a-z0-9-]+)*$'
      )
      or (
        scope in ('wave:1', 'wave:2', 'wave:3', 'wave:4', 'global')
        and not enabled
        and base_ante is null
        and starts_on is null
        and group_slugs is null
      )
    )
  );

alter table public.sports_creation_settings enable row level security;

revoke all on public.sports_creation_settings
from
  public,
  anon,
  authenticated,
  service_role;

grant
select
,
  insert,
update on public.sports_creation_settings to service_role;

-- Missing league rows start off. Pre-existing budgets, opening dates and topics survive.
insert into
  public.sports_creation_settings (
    scope,
    base_ante,
    starts_on,
    group_slugs,
    updated_by
  )
select
  scope,
  100,
  date '1970-01-01',
  array['sports'],
  'system'
from
  unnest(
    array[
      'nba',
      'nhl',
      'wnba',
      'mlb',
      'nfl',
      'epl',
      'laliga',
      'seriea',
      'bundesliga',
      'ligue1',
      'ncaab',
      'ncaaw',
      'ncaaf',
      'mma',
      'atp',
      'pga',
      'cs',
      'valorant',
      'lol',
      'dota'
    ]
  ) as league (scope)
on conflict (scope) do nothing;

insert into
  public.sports_creation_settings (scope, updated_by)
select
  scope,
  'system'
from
  unnest(
    array['wave:1', 'wave:2', 'wave:3', 'wave:4', 'global']
  ) as budget (scope)
on conflict (scope) do nothing;
