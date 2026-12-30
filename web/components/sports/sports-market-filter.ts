import { orderBy, partition, uniqBy } from 'lodash'
import { BDL_LEAGUE_KEYS, BDL_LEAGUES, BdlLeagueKey } from 'common/bdl/leagues'
import type { Contract } from 'common/contract'
import {
  sportsLeagueForSlug,
  sportsNavigationLeague,
} from 'common/sports-league-label'
import { sportsFamily } from 'common/sports-navigation-family'
import {
  AnySportKey,
  SportInfo,
  sportForMarket,
  SportsIndex,
  SportsSubtopic,
  UpcomingMarketRef,
} from 'common/sports-schedule'
import { DAY_MS } from 'common/util/time'
import type { HidesBlocked } from './blocked-topics-state'

/** Market details are cached by ID. Like Futures, use the latest schedule
 * deadline for ordering, expiry and display, including same-ID extensions. */
type ClosingMarket = Pick<
  Contract,
  | 'id'
  | 'creatorId'
  | 'deleted'
  | 'visibility'
  | 'groupSlugs'
  | 'isResolved'
  | 'resolution'
>
export function closingPreview<T extends ClosingMarket>(
  contracts: readonly T[],
  refs: readonly Pick<UpcomingMarketRef, 'id' | 'closeTime'>[],
  league: BdlLeagueKey | null | undefined,
  hides: HidesBlocked,
  now: number
) {
  const byId = new Map(contracts.map((c) => [c.id, c]))
  const available = refs.flatMap(({ id, closeTime }) => {
    const c = byId.get(id)
    if (
      !c ||
      c.deleted ||
      c.visibility !== 'public' ||
      c.isResolved ||
      c.resolution ||
      !Number.isFinite(closeTime) ||
      closeTime <= now ||
      hides(c.groupSlugs) ||
      league === null ||
      (league !== undefined &&
        sportsNavigationLeague(c, c.groupSlugs?.map(sportsLeagueForSlug)) !==
          league)
    )
      return []
    return [{ ...c, closeTime }]
  })
  return orderBy(uniqBy(available, 'id'), 'closeTime').slice(0, 3)
}

/** A future closes at least this far out; sooner is an ordinary market. */
export const FUTURE_MIN_MS = 21 * DAY_MS
/** How many headline futures lead the list, whatever their volume. */
export const PINNED_FUTURES = 3
// A headline future's question names a title, an award or a final.
const HEADLINE_RE =
  /\b(champions?(hip)?|title|mvp|winners?|win the|super bowl|world series|stanley cup|world cup|finals?|playoffs?|ballon d'or|golden boot|top scorer|rookie of the year|player of the year|heisman|relegat\w*)\b/i

/**
 * The sports a market tagged with a broad sport's topic too files under,
 * whichever order its topics come in: the server ranks them first (common's
 * SPORT_LOOKUP_ORDER; sports-market-filter.test.ts checks the two agree).
 */
const NARROW_SPORTS: readonly string[] = ['ncaaf', 'ncaab', 'wnba']

type ClientIndex = { sports: SportInfo[]; topics: SportsSubtopic[] }

/** What filing a market needs: its topics' slugs and, if official, its league. */
export type FiledMarket = {
  groupSlugs?: string[]
  sportsLeague?: string
}

/**
 * The sports index keyed by topic slug, which is what a market carries
 * (groupSlugs), so sportForMarket can file a search result as the server
 * files it by topic id: a sport's own topics first (the NBA's include the
 * Basketball topic), then each topic under one. Topics that group sports
 * (Football, Sports Betting) file nothing. Ties go as on the server: the
 * narrow sports, the other curated ones, then the biggest topics.
 */
export function sportsIndexBySlug(index: ClientIndex): SportsIndex {
  const sportByTopicId: Record<string, AnySportKey> = {}
  const rank: Record<string, number> = {}
  const slugById = new Map(index.topics.map((t) => [t.id, t.slug] as const))
  const claim = (slug: string | undefined, sport: AnySportKey) => {
    if (slug && !(slug in sportByTopicId)) sportByTopicId[slug] = sport
  }
  index.sports.forEach((sport, i) => {
    if (!(sport.key in rank))
      rank[sport.key] = NARROW_SPORTS.includes(sport.key)
        ? NARROW_SPORTS.indexOf(sport.key) - NARROW_SPORTS.length
        : i
    claim(sport.slug, sport.key)
  })
  for (const sport of index.sports)
    for (const id of sport.groupIds) claim(slugById.get(id), sport.key)
  for (const topic of index.topics)
    if (topic.sport !== 'all') claim(topic.slug, topic.sport)
  return {
    sports: index.sports,
    topics: index.topics,
    sportByTopicId,
    rank,
    allGroupIds: [],
  }
}

/** The sport a market files under (sportForMarket), from its topics' slugs. */
export const marketSport = (market: FiledMarket, bySlug: SportsIndex) =>
  sportForMarket(
    { sportsLeague: market.sportsLeague, groupIds: market.groupSlugs ?? [] },
    bySlug
  )

/**
 * Whether a market belongs on a sport's page: its own sport (sportForMarket)
 * is the page's, or a member of the page's family (Basketball takes the NBA
 * and the WNBA; the NBA's page takes only the NBA). The topic search behind
 * the page's lists also returns markets filed under a neighbouring topic.
 */
export function marketFitsSport(
  market: FiledMarket,
  page: AnySportKey,
  bySlug: SportsIndex
) {
  const own = marketSport(market, bySlug)
  return own !== 'other' && (own === page || sportsFamily(own) === page)
}

/**
 * Whether a community market is in a league: it carries the league's own
 * topic (`epl`), or the league is its sport's only one and the market files
 * under that sport (F1's markets in `formula-1`, the NCAAB's in
 * `college-basketball`).
 */
export function marketInLeague(
  market: FiledMarket,
  league: BdlLeagueKey,
  bySlug: SportsIndex
) {
  if ((market.groupSlugs ?? []).some((s) => sportsLeagueForSlug(s) === league))
    return true
  const sport = BDL_LEAGUES[league].sportKey
  const onlyLeague =
    BDL_LEAGUE_KEYS.filter((k) => BDL_LEAGUES[k].sportKey === sport).length ===
    1
  return onlyLeague && marketSport(market, bySlug) === sport
}

type Market = { id: string; question: string; volume?: number }

/**
 * The Futures tab's first two lists from what its two searches found (the
 * most popular, and what's trending), each market in one place: the
 * long-dated ones (closing three weeks out or later), the few headline ones
 * first and the rest by volume; then the others, trending first. `fits` is
 * the page's filter (its sport, its league, community markets not closing
 * this week).
 */
export function futuresSections<T extends Market & { closeTime?: number }>(
  props: {
    futures: readonly T[]
    trending: readonly T[]
    fits: (market: T) => boolean
  },
  now = Date.now()
) {
  const candidates = uniqBy(
    [...props.trending, ...props.futures].filter(props.fits),
    (c) => c.id
  )
  const [longDated, others] = partition(
    candidates,
    (c) => (c.closeTime ?? Infinity) - now > FUTURE_MIN_MS
  )
  const byVolume = orderBy(longDated, (c) => c.volume ?? 0, 'desc')
  const [headline, rest] = partition(byVolume, (c) =>
    HEADLINE_RE.test(c.question)
  )
  const futures = [
    ...headline.slice(0, PINNED_FUTURES),
    ...orderBy(
      [...headline.slice(PINNED_FUTURES), ...rest],
      (c) => c.volume ?? 0,
      'desc'
    ),
  ]
  return { futures, rest: others }
}
