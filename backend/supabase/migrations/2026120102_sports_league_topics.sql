-- Altering sports_creation_settings rows locks them, and creation reads them
-- in its funding transactions. Fail fast rather than queue them.
set
  lock_timeout = '5s';

-- Each league's markets get the topics that today's Odds API markets for the
-- same sport get on prod (🏟️ Sports, the sport and the league), instead of
-- the generic "Sports" topic that 2026112903 seeded. Only rows still at that
-- seed ('{sports}') change, so topics an admin set are kept. A slug that isn't
-- a public topic in this database is left out, so creation never holds on a
-- missing topic (dev has fewer topics than prod; mirror them first); a row
-- with none of its topics present keeps the seed. Safe to rerun.
with
  wanted (scope, slugs) as (
    values
      (
        'nba',
        array['sports-default', 'nba', 'basketball']
      ),
      (
        'wnba',
        array['sports-default', 'wnba', 'basketball']
      ),
      ('nhl', array['sports-default', 'nhl', 'hockey']),
      ('mlb', array['sports-default', 'mlb', 'baseball']),
      ('nfl', array['sports-default', 'nfl', 'football']),
      (
        'epl',
        array['sports-default', 'soccer', 'premiere-league']
      ),
      (
        'laliga',
        array['sports-default', 'soccer', 'la-liga']
      ),
      ('seriea', array['sports-default', 'soccer']),
      ('bundesliga', array['sports-default', 'soccer']),
      (
        'ligue1',
        array['sports-default', 'soccer', 'ligue-1']
      ),
      (
        'ncaab',
        array[
          'sports-default',
          'college-basketball',
          'march-madness'
        ]
      ),
      (
        'ncaaw',
        array[
          'sports-default',
          'womens-ncaa-basketball',
          'march-madness'
        ]
      ),
      (
        'ncaaf',
        array['sports-default', 'college-football']
      ),
      ('mma', array['sports-default', 'mma', 'ufc']),
      (
        'atp',
        array['sports-default', 'tennis', 'atp-tour']
      ),
      ('pga', array['sports-default', 'golf', 'pga']),
      ('cs', array['sports-default', 'esports', 'cs2']),
      (
        'dota',
        array['sports-default', 'esports', 'dota-2']
      ),
      (
        'lol',
        array['sports-default', 'esports', 'league-of-legends']
      ),
      (
        'valorant',
        array['sports-default', 'esports', 'valorant']
      )
  ),
  picked as (
    select
      w.scope,
      array (
        select
          u.slug
        from
          unnest(w.slugs)
        with
          ordinality as u (slug, n)
        where
          exists (
            select
              1
            from
              public.groups g
            where
              g.slug = u.slug
              and g.privacy_status in ('public', 'curated')
          )
        order by
          u.n
      ) as slugs
    from
      wanted w
  )
update public.sports_creation_settings s
set
  group_slugs = picked.slugs,
  updated_at = now()
from
  picked
where
  s.scope = picked.scope
  and s.group_slugs = array['sports']
  and cardinality(picked.slugs) > 0;

reset lock_timeout;
