import { Answer, answerP } from 'common/answer'
import { BdlLeagueKey } from 'common/bdl/leagues'
import { getCpmmProbability } from 'common/calculate-cpmm'
import { Contract, isMultiCpmm, isSportsContract } from 'common/contract'
import { compareGameStartTime } from 'common/sports-game-feed'
import { familyLeagues, sportLeague } from 'common/sports-navigation-family'
import { ScheduleGame } from 'common/sports-schedule'
import { floatingEqual } from 'common/util/math'
import type { HidesBlocked } from './blocked-topics-state'

type WinnerMarket = {
  id: string
  label: 'Season winner' | 'Tournament winner' | 'Event winner'
  teams?: boolean
}

const season = (id: string, teams = false): WinnerMarket => ({
  id,
  label: 'Season winner',
  teams,
})
const tournament = (id: string): WinnerMarket => ({
  id,
  label: 'Tournament winner',
})

// When adding a league or rolling over a season, connect the public winner
// market here. [] explicitly opts into the fixture fallback until one exists.
// See dev-docs/sports-feed-rollout.md for the selection and rollover checklist.
const byLeague: Record<BdlLeagueKey, WinnerMarket[]> = {
  nba: [season('OohrVlZfXTwOBsJVjkIJ', true)], // 2027 NBA Finals
  nfl: [season('OZ68l8zAn2')], // Super Bowl LXI
  mlb: [season('NqAzlsz58P', true)], // 2027 World Series
  ncaaf: [season('qqu06802NC')], // 2026–27 College Football Playoff
  nhl: [],
  wnba: [],
  ncaab: [],
  ncaaw: [],
  cbb: [],
  epl: [season('5RpRy9R2Rd')], // 2026–27 European club titles
  laliga: [season('A282dtZZAt')],
  seriea: [season('LUy6q8g0pu')],
  ucl: [season('6Z9nP5dALL')],
  bundesliga: [],
  ligue1: [],
  mls: [],
  'fifa/worldcup': [],
  euroleague: [],
  eurocup: [],
  bcl: [],
  acb: [],
  bsl: [],
  gbl: [],
  lba: [],
  bbl: [],
  lnb: [],
  aba: [],
  lkl: [],
  vtb: [],
  bnxt: [],
  israel: [],
  cba: [],
  // 2027 Australian Open, Roland-Garros, Wimbledon and US Open.
  atp: ['SQ909zch6q', 'y6Q5QESItU', 'NgypuOEupL', 'ZRyOPtzEPC'].map(tournament),
  wta: ['9sdc9CctUN', '9tEcOqIlQc', 'u0dSEP92AQ', 'Z59hQh2sN2'].map(tournament),
  // 2027 Masters, PGA Championship, US Open and The Open.
  pga: ['plthCA5zlE', 'nLRg6qtC6U', '9l9I9t2hSd', 'EgZUUh0gNQ'].map(tournament),
  lpga: [],
  mma: [],
  f1: [season('l0dusCn002')], // 2027 Drivers' Championship
  cs: [],
  valorant: [],
  lol: [],
  dota: [],
}

const bySport = new Map<string, WinnerMarket[]>([
  ['cricket', [tournament('uIScAy6zuZ')]], // 2027 Cricket World Cup
  ['afl', [season('IcNlAA5c9E')]], // 2027 Premiership
  ['road-bicycle-racing', [tournament('uyqzpySu29')]], // 2027 Tour de France
  ['rugby', [tournament('JCtSlU7ab3ejluBshHnz')]], // 2027 Rugby World Cup
  ['volleyball', [season('6yZIQZdZhA')]], // 2027 Major League Volleyball
  ['olympics', [{ id: 'hUQNCs6Utc', label: 'Event winner' }]], // LA 2028 men's 100 m
])

export function winnerMarkets(
  sport: string,
  league?: BdlLeagueKey
): WinnerMarket[] {
  const single = sportLeague(sport)
  if (single) return league && league !== single ? [] : byLeague[single]
  const leagues = familyLeagues(sport)
  if (league)
    return sport === 'all' || leagues.includes(league) ? byLeague[league] : []
  // Interleave tours so both Australian Opens precede Roland-Garros.
  const slates = leagues.map((key) => byLeague[key])
  const markets = [...(bySport.get(sport) ?? [])]
  for (let i = 0; slates.some((s) => s[i]); i++)
    for (const slate of slates) if (slate[i]) markets.push(slate[i])
  return markets
}

// Linked pricing uses the entire set of pools, including answers outside the
// picker. A partial update can leave a stale p next to a newer pool and prob.
// Wait for a consistent snapshot rather than opening a differently priced ticket.
function validWinnerAnswer(a: Answer, contractId: string) {
  const p = answerP(a)
  return (
    !!a.id?.trim() &&
    a.contractId === contractId &&
    !!a.text?.trim() &&
    Number.isFinite(a.poolYes) &&
    a.poolYes > 0 &&
    Number.isFinite(a.poolNo) &&
    a.poolNo > 0 &&
    Number.isFinite(p) &&
    p > 0 &&
    p < 1 &&
    Number.isFinite(a.prob) &&
    a.prob >= 0 &&
    a.prob <= 1 &&
    (!!a.resolution ||
      floatingEqual(
        a.prob,
        getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, p)
      ))
  )
}

export function openWinners(
  markets: WinnerMarket[],
  contracts: Contract[],
  hides: HidesBlocked,
  now: number
) {
  return markets.flatMap((market) => {
    const c = contracts.find((c) => c.id === market.id)
    if (
      !c ||
      c.visibility !== 'public' ||
      c.deleted ||
      hides(c.groupSlugs) ||
      c.isResolved ||
      c.resolution ||
      c.resolutionTime != null ||
      c.closeTime == null ||
      !Number.isFinite(c.closeTime) ||
      c.closeTime <= now ||
      isSportsContract(c) ||
      !isMultiCpmm(c) ||
      c.outcomeType !== 'MULTIPLE_CHOICE' ||
      !c.shouldAnswersSumToOne ||
      c.resolutions ||
      !Array.isArray(c.answers)
    )
      return []
    const answers = c.answers.filter(
      (a) => !a.resolution && a.resolutionTime == null
    )
    if (
      answers.length < 2 ||
      new Set(c.answers.map((a) => a.id)).size !== c.answers.length ||
      !c.answers.every((a) => validWinnerAnswer(a, c.id))
    )
      return []
    return [
      {
        market,
        contract: c,
        answerCount: answers.length,
        leaders: answers.sort((a, b) => b.prob - a.prob).slice(0, 3),
      },
    ]
  })
}

export type Winner = ReturnType<typeof openWinners>[number]

/** The next distinct fixture on this board, independent of its sort order. */
export function nextFixture(
  games: ScheduleGame[],
  featuredId: string,
  now: number
) {
  return games
    .filter(
      (g) =>
        g.id !== featuredId &&
        g.status === 'upcoming' &&
        (!g.gameState || g.gameState === 'scheduled') &&
        !g.isResolved &&
        !g.isCanceled &&
        !g.reportedFinal &&
        Number.isFinite(g.startTime) &&
        g.startTime > now &&
        g.closeTime > now
    )
    .sort(compareGameStartTime)[0]
}
