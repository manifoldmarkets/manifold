import { orderBy, partition } from 'lodash'
import { sportsFamily } from 'common/sports-navigation-family'
import {
  AnySportKey,
  SportInfo,
  sportForMarket,
  SportsIndex,
  SportsSubtopic,
} from 'common/sports-schedule'
import { DAY_MS } from 'common/util/time'

/** A future closes at least this far out; sooner is an ordinary market. */
export const FUTURE_MIN_MS = 21 * DAY_MS
/** How many headline futures lead the list, whatever their volume. */
export const PINNED_FUTURES = 3
// A headline future's question names a title, an award or a final.
const HEADLINE_RE =
  /\b(champions?(hip)?|title|mvp|winners?|win the|super bowl|world series|stanley cup|world cup|finals?|playoffs?|ballon d'or|golden boot|top scorer|rookie of the year|player of the year|heisman|relegat\w*)\b/i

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
 * (Football, Sports Betting) file nothing. Ties go to the sport listed
 * first: the curated ones, then the biggest topics.
 */
export function sportsIndexBySlug(index: ClientIndex): SportsIndex {
  const sportByTopicId: Record<string, AnySportKey> = {}
  const rank: Record<string, number> = {}
  const slugById = new Map(index.topics.map((t) => [t.id, t.slug] as const))
  const claim = (slug: string | undefined, sport: AnySportKey) => {
    if (slug && !(slug in sportByTopicId)) sportByTopicId[slug] = sport
  }
  index.sports.forEach((sport, i) => {
    if (!(sport.key in rank)) rank[sport.key] = i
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

/**
 * Whether a market belongs on a sport's page: its own sport (sportForMarket)
 * is the page's, or a member of the page's family (Basketball takes the NBA
 * and the WNBA; the NBA's page takes only the NBA). The topic search behind
 * the page's lists also returns markets filed under a neighbouring topic,
 * like an F1 market in a basketball subtopic.
 */
export function marketFitsSport(
  market: FiledMarket,
  page: AnySportKey,
  bySlug: SportsIndex
) {
  const own = sportForMarket(
    { sportsLeague: market.sportsLeague, groupIds: market.groupSlugs ?? [] },
    bySlug
  )
  return own !== 'other' && (own === page || sportsFamily(own) === page)
}

type Market = { id: string; question: string; volume?: number }

/**
 * The Futures tab's first two lists from what the searches found, each
 * market in one place: the long-dated ones (closing three weeks out or
 * later), the few headline ones first and the rest by volume; then the
 * trending ones that aren't futures. `fits` is the page's filter (its sport,
 * its league, community markets not closing this week).
 */
export function futuresSections<T extends Market & { closeTime?: number }>(
  props: {
    futures: readonly T[]
    trending: readonly T[]
    fits: (market: T) => boolean
  },
  now = Date.now()
) {
  const longDated = props.futures.filter(
    (c) => props.fits(c) && (c.closeTime ?? Infinity) - now > FUTURE_MIN_MS
  )
  const byVolume = orderBy(longDated, (c) => c.volume ?? 0, 'desc')
  const [headline, others] = partition(byVolume, (c) =>
    HEADLINE_RE.test(c.question)
  )
  const futures = [
    ...headline.slice(0, PINNED_FUTURES),
    ...orderBy(
      [...headline.slice(PINNED_FUTURES), ...others],
      (c) => c.volume ?? 0,
      'desc'
    ),
  ]
  const futureIds = new Set(futures.map((c) => c.id))
  const seen = new Set<string>()
  const rest = props.trending.filter((c) => {
    if (!props.fits(c) || futureIds.has(c.id) || seen.has(c.id)) return false
    seen.add(c.id)
    return true
  })
  return { futures, rest }
}
