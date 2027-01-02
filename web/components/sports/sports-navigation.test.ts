import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BDL_LEAGUE_KEYS, BDL_LEAGUES } from 'common/bdl/leagues'
import {
  leaguePageSport,
  sportsFamilies,
  sportsFamily,
} from 'common/sports-navigation-family'
import {
  CURATED_SPORTS,
  SportInfo,
  sportFromSlug,
  sportSlug,
} from 'common/sports-schedule'
import {
  hasSportsResult,
  isFamilyLeagueList,
  leagueHref,
  leagueRailChoices,
  liveByLeague,
  matchesGameLeague,
  sportsLeague,
  sportsRailOrder,
  sportsRedirect,
  sportsView,
  sportsViewHref,
  SPORTS_VIEWS,
} from './sports-navigation'

test('league activity uses the browsing league and only live fixtures', () => {
  const session = {
    sessionId: 1,
    label: 'Race',
    startTime: 1,
    closeTime: 2,
    markets: [],
  }
  assert.deepEqual(
    liveByLeague(
      [
        { status: 'upcoming', sportsLeagueKey: 'nba' },
        { status: 'finished', navigationLeagueKey: 'nhl' },
        { status: 'live', navigationLeagueKey: 'nba', sportsLeagueKey: 'nhl' },
        { status: 'live', sportsLeagueKey: 'nba' },
        { status: 'live' },
      ],
      [
        {
          sessions: [
            { ...session, status: 'live' },
            { ...session, sessionId: 2, status: 'upcoming' },
          ],
        },
      ]
    ),
    { nba: 2, f1: 1 }
  )
})

/** Runs `body` with the new sports navigation switched off, as a rollback. */
function withNavigationOff(body: () => void) {
  const before = process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
  try {
    body()
  } finally {
    if (before === undefined) delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
    else process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = before
  }
}

/** Where a sports URL redirects, as its page works it out. */
const go = (path: string) => {
  const url = new URL(path, 'http://localhost')
  return sportsRedirect(url.pathname.split('/')[2], path)
}

test('every view and league round-trips through a shareable sports URL', () => {
  assert.deepEqual(
    SPORTS_VIEWS.map(([, title]) => title),
    ['Schedule', 'Live', 'Results', 'Futures', 'My picks']
  )
  for (const league of BDL_LEAGUE_KEYS) {
    const family = sportsFamily(BDL_LEAGUES[league].sportKey, league)
    for (const [view] of SPORTS_VIEWS) {
      const url = new URL(
        sportsViewHref(family, view, league),
        'http://localhost'
      )
      assert.equal(url.pathname, '/sports/' + sportSlug(family))
      assert.equal(sportFromSlug(url.pathname.split('/')[2]), family)
      assert.equal(
        sportsLeague(url.searchParams.get('league') ?? undefined),
        league
      )
      assert.equal(sportsView(url.searchParams.get('tab') ?? undefined), view)
    }
  }
  assert.equal(sportsViewHref('all', 'schedule'), '/sports')
  assert.equal(
    sportsViewHref('soccer', 'results', 'fifa/worldcup'),
    '/sports/soccer?tab=results&league=fifa%2Fworldcup'
  )
  assert.equal(sportsViewHref('nba', 'picks'), '/sports/nba?tab=picks')
})

test('changing tabs preserves invalid league links until All leagues is chosen', () => {
  for (const invalid of ['other-league', '', ['nba', 'wnba']]) {
    for (const [view] of SPORTS_VIEWS) {
      const href = sportsViewHref('basketball', view, invalid)
      const values = new URL(href, 'http://localhost').searchParams.getAll(
        'league'
      )
      assert.deepEqual(values, Array.isArray(invalid) ? invalid : [invalid])
      assert.equal(sportsLeague(values.length === 1 ? values[0] : values), null)
    }
  }
  assert.equal(
    sportsViewHref('basketball', 'live', 'all'),
    '/sports/basketball?tab=live'
  )
})

test('a selected empty league stays in its family rail', () => {
  assert.deepEqual(leagueRailChoices('basketball', ['nba'], 'wnba'), [
    'nba',
    'wnba',
  ])
  assert.deepEqual(leagueRailChoices('basketball', ['nba'], 'nba'), ['nba'])
  assert.deepEqual(leagueRailChoices('all', [], 'f1'), ['f1'])
  assert.deepEqual(leagueRailChoices('soccer', ['epl'], 'wnba'), ['epl'])
  assert.deepEqual(leagueRailChoices('soccer', ['epl'], null), ['epl'])
})

test('legacy games, tools and live links remain usable', () => {
  for (const old of ['games', 'upcoming', undefined])
    assert.equal(sportsView(old), 'schedule')
  assert.equal(sportsView(undefined, 'live'), 'live')
  assert.equal(sportsView('picks', 'live'), 'picks')
  assert.equal(sportsView('leaderboards'), 'leaderboards')
  assert.equal(sportsView('markets'), 'futures')
  assert.equal(sportsView('topic'), 'topic')
})

test('family rails merge only related native sports, without changing source topic IDs', () => {
  const row = (key: string, groupIds: string[]): SportInfo => ({
    key,
    label: key,
    longLabel: key,
    emoji: '',
    groupIds,
  })
  const native = [
    row('nba', ['a', 'b']),
    row('wnba', ['c']),
    row('basketball', ['b']),
    row('nfl', ['d']),
    row('soccer', ['e']),
    row('college-baseball', ['f']),
    row('cycling', ['g']),
  ]
  const families = sportsFamilies(native)
  assert.deepEqual(
    families.map((f) => f.key),
    ['basketball', 'football', 'soccer', 'baseball', 'cycling']
  )
  assert.deepEqual(families[0].groupIds, ['a', 'b', 'c'])
  assert.deepEqual(native[0].groupIds, ['a', 'b'])
  assert.equal(sportsFamily('other', 'cbb'), 'baseball')
  assert.equal(sportsFamily('other'), 'other')
})

test('a missing old-worker league, invalid league or conflicting projection never broadens a league view', () => {
  const game = { navigationLeagueKey: 'wnba', sportsLeagueKey: 'nba' } as const
  assert.equal(matchesGameLeague(game, 'wnba'), true)
  assert.equal(matchesGameLeague(game, 'nba'), false)
  assert.equal(matchesGameLeague({}, 'wnba'), false)
  for (const invalid of ['unknown', ['nba', 'wnba']])
    assert.equal(matchesGameLeague(game, sportsLeague(invalid)), false)
  assert.equal(matchesGameLeague({}, sportsLeague(undefined)), true)
})

test('results require actual provider final or native settlement', () => {
  assert.equal(hasSportsResult({ isResolved: false }), false)
  assert.equal(
    hasSportsResult({ isResolved: false, reportedFinal: true }),
    true
  )
  assert.equal(hasSportsResult({ isResolved: true }), true)
  assert.equal(hasSportsResult({ isResolved: true, isCanceled: true }), false)
})

test('every league has one URL: its own page, or its family page filtered to it', () => {
  // The single-league sports keep their page.
  const own = Object.fromEntries(
    BDL_LEAGUE_KEYS.flatMap((l) => {
      const sport = leaguePageSport(l)
      return sport ? [[l, sport]] : []
    })
  )
  assert.deepEqual(own, {
    nba: 'nba',
    nfl: 'nfl',
    nhl: 'nhl',
    wnba: 'wnba',
    mlb: 'mlb',
    ncaaf: 'ncaaf',
    ncaab: 'ncaab',
    ncaaw: 'wncaab',
    f1: 'f1',
  })
  assert.equal(leagueHref('nba'), '/sports/nba')
  assert.equal(leagueHref('ncaaw'), '/sports/wncaab')
  assert.equal(leagueHref('f1'), '/sports/f1')
  assert.equal(leagueHref('nba', 'live'), '/sports/nba?tab=live')
  assert.equal(leagueHref('nba', 'schedule'), '/sports/nba')
  assert.equal(leagueHref('epl'), '/sports/soccer?league=epl')
  assert.equal(
    leagueHref('epl', 'results'),
    '/sports/soccer?tab=results&league=epl'
  )
  assert.equal(leagueHref('euroleague'), '/sports/basketball?league=euroleague')
  assert.equal(leagueHref('cbb'), '/sports/baseball?league=cbb')
  assert.equal(leagueHref('mma'), '/sports/mma?league=mma')
  assert.equal(leagueHref('cs'), '/sports/esports?league=cs')
  assert.equal(leagueHref('atp'), '/sports/tennis?league=atp')
  // Every league's URL is already where it belongs.
  for (const league of BDL_LEAGUE_KEYS)
    for (const [view] of SPORTS_VIEWS) {
      const href = leagueHref(league, view)
      assert.equal(go(href), undefined, href)
      const param = new URL(href, 'http://localhost').searchParams.get('league')
      assert.equal(sportsLeague(param ?? league), league)
    }
})

test('league aliases and names read as the league', () => {
  assert.equal(sportsLeague('ufc'), 'mma')
  assert.equal(sportsLeague('UFC'), 'mma')
  assert.equal(sportsLeague('cs2'), 'cs')
  assert.equal(sportsLeague('NBA'), 'nba')
  assert.equal(sportsLeague('wncaab'), 'ncaaw')
  assert.equal(sportsLeague('premier-league'), 'epl')
  assert.equal(sportsLeague('constructor'), null)
  assert.equal(sportsLeague('__proto__'), null)
})

test('duplicate league URLs go to the league URL, keeping the rest', () => {
  assert.equal(go('/sports/basketball?league=nba'), '/sports/nba')
  assert.equal(go('/sports?league=nba'), '/sports/nba')
  assert.equal(
    go('/sports?league=nba&tab=live&r=abc#top'),
    '/sports/nba?tab=live&r=abc#top'
  )
  assert.equal(go('/sports/basketball?league=ncaaw'), '/sports/wncaab')
  assert.equal(go('/sports/motorsport?league=f1'), '/sports/f1')
  assert.equal(go('/sports?league=f1'), '/sports/f1')
  assert.equal(go('/sports/nba?league=nba'), '/sports/nba')
  assert.equal(go('/sports/nba?league=wnba'), '/sports/wnba')
  assert.equal(
    go('/sports/nba?league=euroleague'),
    '/sports/basketball?league=euroleague'
  )
  assert.equal(go('/sports?league=epl&r=x'), '/sports/soccer?league=epl&r=x')
  assert.equal(go('/sports/soccer?league=epl'), undefined)
  assert.equal(go('/sports/soccer?tab=live&league=epl'), undefined)
  // Aliases and names.
  assert.equal(go('/sports?league=ufc'), '/sports/mma?league=mma')
  assert.equal(go('/sports/mma?league=ufc'), '/sports/mma?league=mma')
  assert.equal(go('/sports/esports?league=cs2'), '/sports/esports?league=cs')
  assert.equal(go('/sports/soccer?league=EPL'), '/sports/soccer?league=epl')
  // Not a league, another sport's league, or several: dropped.
  assert.equal(go('/sports/soccer?league=nope&r=x'), '/sports/soccer?r=x')
  assert.equal(go('/sports/soccer?league=nba'), '/sports/soccer')
  assert.equal(go('/sports/nba?league=epl&tab=live'), '/sports/nba?tab=live')
  assert.equal(go('/sports/soccer?league=epl&league=ucl'), '/sports/soccer')
  assert.equal(go('/sports/soccer?league=all'), '/sports/soccer')
  assert.equal(go('/sports?league=nope'), '/sports')
})

test('merged sports, topic slugs and legacy URLs open their page', () => {
  assert.equal(go('/sports/motorsports'), '/sports/motorsport')
  assert.equal(go('/sports/combat-sports?tab=live'), '/sports/mma?tab=live')
  assert.equal(go('/sports/racing'), '/sports/motorsport')
  assert.equal(go('/sports/formula-1'), '/sports/f1')
  assert.equal(go('/sports/ice-hockey'), '/sports/hockey')
  assert.equal(go('/sports/american-football'), '/sports/football')
  assert.equal(go('/sports/college-basketball'), '/sports/ncaab')
  assert.equal(go('/sports/NBA?r=x#a'), '/sports/nba?r=x#a')
  assert.equal(go('/sports/all?r=x'), '/sports?r=x')
  assert.equal(go('/sports/all?sport=nba'), '/sports')
  assert.equal(go('/sports/nba'), undefined)
  assert.equal(go('/sports/motorsport'), undefined)
  assert.equal(go('/sports/basketball'), undefined)
  assert.equal(go('/sports/road-bicycle-racing'), undefined)
  // Prototype names are just unknown sports.
  assert.equal(go('/sports/constructor'), undefined)
  assert.equal(go('/sports/__proto__'), undefined)
  // The old pickers on /sports keep the referrer, league and anchor.
  assert.equal(go('/sports?sport=nba&r=x#a'), '/sports/nba?r=x#a')
  assert.equal(
    go('/sports?sport=soccer&league=epl&r=x'),
    '/sports/soccer?league=epl&r=x'
  )
  assert.equal(go('/sports?sport=live'), '/sports?tab=live')
  assert.equal(go('/sports?sport=all&r=x'), '/sports?r=x')
  assert.equal(go('/sports?tab=epl&r=x'), '/sports/soccer?r=x&league=epl')
  assert.equal(go('/sports?tab=nfl'), '/sports/nfl')
  assert.equal(go('/sports?tab=live'), undefined)
  assert.equal(go('/sports'), undefined)
})

test('with the new navigation off, family URLs open a plain sport and leagues stay put', () => {
  withNavigationOff(() => {
    assert.equal(go('/sports/motorsport?r=x'), '/sports/f1?r=x')
    assert.equal(go('/sports/baseball'), '/sports/mlb')
    assert.equal(go('/sports/basketball'), undefined)
    // Motorsports and Combat Sports keep their own pages.
    assert.equal(go('/sports/motorsports'), undefined)
    assert.equal(go('/sports/combat-sports'), undefined)
    assert.equal(go('/sports/soccer?league=nope'), undefined)
    assert.equal(go('/sports?tab=epl&r=x'), '/sports/soccer?r=x')
    assert.equal(go('/sports?sport=nba'), '/sports/nba')
    assert.equal(go('/sports?sport=live'), undefined)
    assert.equal(sportSlug('motorsports'), 'motorsports')
  })
})

test('a single-league page offers its family until the API lists it', () => {
  // The API before family lists: only the page's own league.
  assert.deepEqual(leagueRailChoices('nba', ['nba'], undefined), [
    'nba',
    'wnba',
    'ncaab',
    'ncaaw',
  ])
  assert.deepEqual(leagueRailChoices('f1', ['f1'], undefined), ['f1'])
  // The family's list seen on its page wins over the fallback.
  assert.deepEqual(
    leagueRailChoices('nba', ['nba'], undefined, ['euroleague', 'nba']),
    ['nba', 'euroleague']
  )
  // An API with family lists.
  assert.deepEqual(
    leagueRailChoices('nba', ['wnba', 'nba', 'euroleague'], undefined),
    ['nba', 'wnba', 'euroleague']
  )
  // While a league view loads, the last list holds the row in place.
  assert.deepEqual(
    leagueRailChoices('soccer', [], 'ucl', ['ucl', 'epl', 'laliga']),
    ['epl', 'laliga', 'ucl']
  )
  // A sport opened for the first time: its leagues from the rail's list,
  // until its own response; a list seen on its page wins.
  const rail = ['nfl', 'nba', 'epl', 'laliga', 'mma'] as const
  assert.deepEqual(leagueRailChoices('soccer', [], null, [], [...rail]), [
    'epl',
    'laliga',
  ])
  assert.deepEqual(leagueRailChoices('basketball', [], null, [], [...rail]), [
    'nba',
  ])
  assert.deepEqual(
    leagueRailChoices('soccer', [], null, ['seriea'], [...rail]),
    ['seriea']
  )
  assert.deepEqual(
    leagueRailChoices('soccer', ['epl', 'ucl'], null, [], [...rail]),
    ['epl', 'ucl']
  )
  assert.deepEqual(
    leagueRailChoices('all', [], null, [], [...rail]),
    [...rail].sort(
      (a, b) => BDL_LEAGUE_KEYS.indexOf(a) - BDL_LEAGUE_KEYS.indexOf(b)
    )
  )
  assert.equal(isFamilyLeagueList('nba', ['nba']), false)
  assert.equal(isFamilyLeagueList('nba', ['nba', 'wnba']), true)
  assert.equal(isFamilyLeagueList('basketball', ['nba']), true)
  assert.equal(isFamilyLeagueList('soccer', []), false)
})

test('a hidden league leaves the row, and nothing stale takes its place', () => {
  const esports = (league: string) => league === 'cs' || league === 'dota'
  // All sports with its Esports switch off.
  assert.deepEqual(
    leagueRailChoices(
      'all',
      ['nba', 'cs', 'epl', 'dota'],
      null,
      [],
      [],
      esports
    ),
    ['nba', 'epl']
  )
  // Only a hidden league has games now: the NBA from an earlier read doesn't
  // come back to fill the row.
  assert.deepEqual(
    leagueRailChoices('all', ['cs'], null, ['cs', 'nba'], ['cs'], esports),
    []
  )
  // While the page's own list loads, the earlier read holds the row, without
  // the hidden leagues.
  assert.deepEqual(
    leagueRailChoices('all', [], null, ['cs', 'nba', 'nhl'], [], esports),
    ['nba', 'nhl']
  )
  assert.deepEqual(
    leagueRailChoices('all', [], null, [], ['dota', 'nfl'], esports),
    ['nfl']
  )
  // Nothing hidden: as before.
  assert.deepEqual(leagueRailChoices('all', ['cs', 'nba'], null), ['nba', 'cs'])
})

test('Motorsports and Combat Sports join their families: one chip each', () => {
  const topicSports = ['motorsports', 'combat-sports', 'road-bicycle-racing']
  const families = sportsFamilies([
    ...CURATED_SPORTS,
    ...topicSports.map((key) => ({
      key,
      label: key,
      longLabel: key,
      emoji: '',
      groupIds: [key + '-topic'],
      slug: key,
    })),
  ])
  const byKey = new Map(families.map((f) => [f.key, f]))
  for (const gone of ['motorsports', 'combat-sports', 'f1', 'nba'])
    assert.equal(byKey.get(gone), undefined)
  assert.equal(byKey.get('racing')?.label, 'Motorsport')
  assert.equal(byKey.get('racing')?.slug, 'motorsports')
  assert.ok(byKey.get('racing')?.groupIds.includes('motorsports-topic'))
  assert.equal(byKey.get('mma')?.label, 'MMA')
  assert.equal(byKey.get('mma')?.slug, 'mma')
  assert.ok(byKey.get('mma')?.groupIds.includes('combat-sports-topic'))
  assert.equal(byKey.get('basketball')?.slug, 'basketball')
  assert.equal(byKey.get('baseball')?.slug, 'baseball')
  assert.equal(byKey.get('football')?.slug, 'american-football')
  assert.equal(byKey.get('hockey')?.slug, 'ice-hockey')
  assert.equal(families.filter((f) => f.label === 'Motorsport').length, 1)
  assert.equal(families.filter((f) => f.label === 'MMA').length, 1)
  assert.equal(sportSlug('motorsports'), 'motorsport')
  assert.equal(sportSlug('combat-sports'), 'mma')
  assert.equal(sportFromSlug('motorsport'), 'racing')
  assert.equal(sportsFamily('combat-sports'), 'mma')
})

test('the rail keeps its order for the visit; quiet sports wait in More', () => {
  const sports = ['basketball', 'football', 'baseball', 'hockey', 'soccer']
  // First data: games first (Basketball, Soccer), then community markets
  // (Hockey). Baseball and Football have neither.
  const first = sportsRailOrder({
    sports,
    active: ['basketball', 'soccer', 'hockey'],
    shown: undefined,
    selected: 'all',
  })
  assert.deepEqual(first.rail, ['basketball', 'soccer', 'hockey'])
  assert.deepEqual(first.more, [
    'basketball',
    'soccer',
    'hockey',
    'football',
    'baseball',
  ])
  // Later, Football's games start and Hockey's markets close: Football
  // joins at the end and nothing moves.
  const later = sportsRailOrder({
    sports,
    active: ['basketball', 'football', 'soccer'],
    shown: first.shown,
    selected: 'all',
  })
  assert.deepEqual(later.rail, ['basketball', 'soccer', 'hockey', 'football'])
  // A quiet sport, open, gets a chip at the end for as long as it's open.
  const open = sportsRailOrder({
    sports,
    active: [],
    shown: later.shown,
    selected: 'baseball',
  })
  assert.deepEqual(open.rail, [
    'basketball',
    'soccer',
    'hockey',
    'football',
    'baseball',
  ])
  assert.deepEqual(open.shown, later.shown)
})
