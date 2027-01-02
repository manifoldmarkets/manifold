import { ArrowRightIcon, PlusIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import dayjs from 'dayjs'
import { chunk, orderBy } from 'lodash'
import Link from 'next/link'
import { ReactNode, useId, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { formatJustTime } from 'client-common/lib/time'
import type { BdlLeagueKey } from 'common/bdl/leagues'
import { Contract, isSportsContract } from 'common/contract'
import {
  sportsLeagueForSlug,
  sportsNavigationLeague,
} from 'common/sports-league-label'
import { sportsFamily } from 'common/sports-navigation-family'
import {
  SportInfo,
  sportGroupIds,
  UpcomingMarketRef,
} from 'common/sports-schedule'
import { WEEK_MS } from 'common/util/time'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useHidesBlocked } from './blocked-topics'
import { MarketLoadError, RelatedMarketRow } from './game-related-markets'
import { SearchToggle } from './game-feed-tools'
import { groupByDay } from './game-feed-utils'
import {
  FiledMarket,
  FUTURE_MIN_MS,
  futuresSections,
  marketFitsSport,
  marketInLeague,
  sportsIndexBySlug,
} from './sports-market-filter'
import { useBoardQuery, useSearchText } from './sports-url-state'
import { useSportsIndex } from './use-sports-index'

const PREVIEW = 8
const CLOSING_PREVIEW = 6

/** The sports index keyed by topic slug, once it's in (sportsIndexBySlug). */
function useSportsBySlug() {
  const { index, failed } = useSportsIndex()
  const bySlug = useMemo(() => index && sportsIndexBySlug(index), [index])
  return { bySlug, failed }
}

/**
 * The filter for a sport page's market lists: undefined until the sports
 * index is in (so off-topic markets never flash up); everything on All, on a
 * topic's page and when the index fails to load.
 */
export function useSportMarketFilter(sport: SportInfo | 'all') {
  const { bySlug, failed } = useSportsBySlug()
  if (sport === 'all' || failed) return () => true
  if (!bySlug) return undefined
  // A topic's page (or a sport the index doesn't have) keeps its topic's.
  const known = bySlug.sports.some(
    (s) => s.key === sport.key || sportsFamily(s.key) === sport.key
  )
  if (!known) return () => true
  return (market: FiledMarket) => marketFitsSport(market, sport.key, bySlug)
}

/**
 * The topic to search a sport's markets in and file new ones under: its own,
 * or for a family that has none, the topic of the same name (Basketball,
 * Baseball; Motorsports for Motorsport).
 */
export function useSportTopicSlug(sport: SportInfo | 'all') {
  const { index } = useSportsIndex()
  if (sport === 'all') return 'sports-default'
  if (sport.slug) return sport.slug
  const names = [sport.label.toLowerCase(), `${sport.label.toLowerCase()}s`]
  return index?.topics.find(
    (t) => t.slug === sport.key || names.includes(t.label.toLowerCase())
  )?.slug
}

/** Search every market of a sport: in its topic when it has one. */
export function sportSearchHref(query: string, topicSlug: string | undefined) {
  const q = encodeURIComponent(query.trim())
  return topicSlug ? `/browse?tf=${topicSlug}&q=${q}` : `/browse?q=${q}`
}

/** "Search all Basketball markets for "champion"", for a search that came up empty. */
export function SearchAllMarkets(props: {
  query: string
  sport: SportInfo | 'all'
  className?: string
}) {
  const { query, sport, className } = props
  const slug = useSportTopicSlug(sport)
  const label = sport === 'all' ? 'sports' : sport.label
  return (
    <Link
      href={sportSearchHref(query, slug)}
      className={clsx(
        'text-primary-700 hover:text-primary-800 inline-flex min-h-[40px] items-center gap-1 text-sm font-semibold',
        className
      )}
    >
      Search all {label} markets for "{query.trim()}"
      <ArrowRightIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
    </Link>
  )
}

/**
 * Markets that aren't tied to a specific game: what's hot in this sport right
 * now, and the season-long futures (MVP, champion, playoff spots…).
 */
export function SportsMarketSections(props: {
  excluded?: ReadonlySet<string>
  sport: SportInfo | 'all'
  className?: string
  /** Hold the fetches until the page knows which sport it is showing. */
  enabled?: boolean
}) {
  const { sport, className, enabled = true } = props
  const hides = useHidesBlocked()
  const fits = useSportMarketFilter(sport)
  const key = sport === 'all' ? 'all' : sport.key
  const gids = (sport === 'all' ? sportGroupIds('all') : sport.groupIds).join(
    ','
  )
  const label = sport === 'all' ? 'sports' : sport.label
  const seeAllHref = useSeeAllHref(sport)

  // Distinct cache slots: useAPIGetter keys its data by path, so two calls to
  // the same endpoint would otherwise overwrite each other.
  const trending = useAPIGetter(
    'search-markets-full',
    { term: '', filter: 'open', sort: 'score', gids, limit: 30 },
    undefined,
    `sports-trending-${key}`,
    enabled && gids.length > 0
  )
  const futures = useAPIGetter(
    'search-markets-full',
    { term: '', filter: 'open', sort: 'liquidity', gids, limit: 40 },
    undefined,
    `sports-futures-${key}`,
    enabled && gids.length > 0
  )

  // An empty topic set must never become an unfiltered search.
  if (!gids) return null

  const now = Date.now()
  const shown = (c: Contract) =>
    !props.excluded?.has(c.id) &&
    !isSportsContract(c) &&
    !hides(c.groupSlugs) &&
    !!fits?.(c)
  // What closes within the week is already in Closing this week above (the
  // schedule's list, which these sections sit under), or on a game's card.
  const trendingMarkets = (trending.data ?? [])
    .filter((c) => shown(c) && (c.closeTime ?? Infinity) - now > WEEK_MS)
    .slice(0, 8)
  const trendingIds = new Set(trendingMarkets.map((c) => c.id))
  const futuresMarkets = (futures.data ?? [])
    .filter(
      (c) =>
        shown(c) &&
        !trendingIds.has(c.id) &&
        (c.closeTime ?? 0) - now > FUTURE_MIN_MS
    )
    .slice(0, 8)

  return (
    <Col className={clsx('gap-5', className)}>
      <MarketSection
        title={
          sport === 'all' ? 'Trending across sports' : `Trending in ${label}`
        }
        contracts={trendingMarkets}
        loading={(trending.loading && !trending.data) || !fits}
        seeAllHref={seeAllHref}
      />
      <MarketSection
        title="Futures & season-long"
        contracts={futuresMarkets}
        loading={(futures.loading && !futures.data) || !fits}
        seeAllHref={seeAllHref}
      />
    </Col>
  )
}

/**
 * The Futures tab: the sport's headline futures (champion, MVP, the title),
 * most traded first with the biggest few pinned on top; then what closes
 * this week; then the rest of what's trending. Each market shows once, in
 * the first section it fits. Game rows stay on Schedule.
 */
export function SportFutures(props: {
  sport: SportInfo | 'all'
  /** This week's markets (the schedule's), already scoped to the league. */
  refs: UpcomingMarketRef[]
  league?: BdlLeagueKey | null
  sportsByKey: Record<string, SportInfo>
  enabled: boolean
  /** Above the futures: F1's title fight. */
  pinned?: ReactNode
  /** Where the search goes: the end of the tab row. */
  toolsSlot?: HTMLElement | null
}) {
  const { sport, refs, league, sportsByKey, enabled, pinned } = props
  const hides = useHidesBlocked()
  const fits = useSportMarketFilter(sport)
  const { bySlug } = useSportsBySlug()
  const { state, update } = useBoardQuery()
  const [query, setQuery] = useSearchText(state.q, (q) => update({ q }))
  const key = sport === 'all' ? 'all' : sport.key
  const gids = (sport === 'all' ? sportGroupIds('all') : sport.groupIds).join(
    ','
  )
  const label = sport === 'all' ? 'sports' : sport.label
  const slug = useSportTopicSlug(sport)
  const seeAllHref = useSeeAllHref(sport)

  const futures = useAPIGetter(
    'search-markets-full',
    { term: '', filter: 'open', sort: 'most-popular', gids, limit: 60 },
    undefined,
    `sports-futures-tab-${key}`,
    enabled && gids.length > 0
  )
  // The same request (and cache slot) as the sections elsewhere.
  const trending = useAPIGetter(
    'search-markets-full',
    { term: '', filter: 'open', sort: 'score', gids, limit: 30 },
    undefined,
    `sports-trending-${key}`,
    enabled && gids.length > 0
  )
  const closing = useMarketsByIds(
    refs.map((r) => r.id),
    key
  )

  const normalized = query.trim().toLowerCase()
  const matches = (c: Contract) =>
    !normalized || c.question.toLowerCase().includes(normalized)
  const visible = (c: Contract) =>
    !c.deleted && c.visibility === 'public' && !hides(c.groupSlugs)
  // A league picked: a community market is in it when it carries the
  // league's topic, or files under a sport whose only league it is.
  const inLeague = (c: Contract) =>
    league === undefined ||
    (league !== null && !!bySlug && marketInLeague(c, league, bySlug))
  const now = Date.now()

  const closeTimes = new Map(refs.map((r) => [r.id, r.closeTime] as const))
  const closingMarkets = (closing.data ?? []).filter(
    (c) =>
      visible(c) &&
      (league === undefined ||
        sportsNavigationLeague(c, c.groupSlugs?.map(sportsLeagueForSlug)) ===
          league)
  )
  const closingIds = new Set(refs.map((r) => r.id))
  const community = (c: Contract) =>
    visible(c) &&
    !isSportsContract(c) &&
    !closingIds.has(c.id) &&
    inLeague(c) &&
    !!fits?.(c)

  const { futures: futureMarkets, rest: restMarkets } = futuresSections(
    {
      futures: futures.data ?? [],
      trending: trending.data ?? [],
      fits: community,
    },
    now
  )

  const shownFutures = futureMarkets.filter(matches)
  const shownClosing = closingMarkets.filter(matches)
  const shownRest = restMarkets.filter(matches)
  // Futures and the rest come from both searches.
  const listsLoading =
    (futures.loading && !futures.data) ||
    (trending.loading && !trending.data) ||
    !fits ||
    (league !== undefined && !bySlug)
  const closingLoading = refs.length > 0 && !closing.data && !closing.error
  const loading = listsLoading || closingLoading
  const nothingMatches =
    !!normalized &&
    !loading &&
    shownFutures.length + shownClosing.length + shownRest.length === 0

  const search = (
    <SearchToggle
      query={query}
      onQuery={setQuery}
      label={`Search ${label} markets`}
      placeholder="Search markets"
    />
  )

  return (
    <Col className="min-w-0 gap-6">
      {props.toolsSlot === undefined ? (
        <div className="flex justify-end">{search}</div>
      ) : (
        props.toolsSlot && createPortal(search, props.toolsSlot)
      )}
      {!normalized && pinned}
      {nothingMatches ? (
        <Col className="border-ink-200 items-center gap-1 rounded-xl border border-dashed px-5 py-8 text-center">
          <h3 className="text-ink-900 font-semibold">
            Nothing here matches "{query.trim()}"
          </h3>
          <SearchAllMarkets query={query} sport={sport} />
        </Col>
      ) : (
        <>
          <MarketSection
            title="Futures"
            contracts={shownFutures}
            loading={listsLoading}
            seeAllHref={seeAllHref}
            preview={PREVIEW}
            empty={
              league === undefined && !normalized
                ? `No ${label} futures yet.`
                : undefined
            }
          />
          <ClosingThisWeek
            contracts={shownClosing}
            closeTimes={closeTimes}
            loading={closingLoading}
            onRetry={closing.error ? closing.refresh : undefined}
            showSport={sport === 'all'}
            sportsByKey={sportsByKey}
            refs={refs}
          />
          <MarketSection
            title={sport === 'all' ? 'Trending across sports' : `More ${label}`}
            contracts={shownRest}
            loading={listsLoading}
            seeAllHref={seeAllHref}
            preview={PREVIEW}
          />
          {normalized && !loading && (
            <SearchAllMarkets query={query} sport={sport} className="px-1" />
          )}
        </>
      )}
      <MakeSportMarket sport={sport} topicSlug={slug} />
    </Col>
  )
}

// The sport's topic on /browse (`tf` is its topic filter).
function useSeeAllHref(sport: SportInfo | 'all') {
  const slug = useSportTopicSlug(sport)
  const label = sport === 'all' ? 'sports' : sport.label
  return slug ? `/browse?tf=${slug}` : `/browse?q=${encodeURIComponent(label)}`
}

// A sport's markets by id, a hundred to a request (the endpoint's limit), in
// the cache slots UpcomingMarkets uses for the same ids.
function useMarketsByIds(ids: string[], sport: string) {
  const [a = [], b = [], c = []] = chunk(ids.slice(0, 300), 100)
  const first = useAPIGetter(
    'markets-by-ids',
    { ids: a },
    undefined,
    `sports-upcoming-${sport}-${a.join(',')}`,
    a.length > 0
  )
  const second = useAPIGetter(
    'markets-by-ids',
    { ids: b },
    undefined,
    `sports-upcoming-${sport}-${b.join(',')}`,
    b.length > 0
  )
  const third = useAPIGetter(
    'markets-by-ids',
    { ids: c },
    undefined,
    `sports-upcoming-${sport}-${c.join(',')}`,
    c.length > 0
  )
  const used = [
    { ids: a, got: first },
    { ids: b, got: second },
    { ids: c, got: third },
  ].filter((part) => part.ids.length > 0)
  const failed = used.find(({ got }) => got.error && !got.data)
  const data = used.every(({ got }) => got.data)
    ? used.flatMap(({ got }) => got.data ?? [])
    : undefined
  return {
    data: ids.length === 0 ? [] : data,
    error: failed?.got.error,
    refresh: () => used.forEach(({ got }) => void got.refresh()),
  }
}

function ClosingThisWeek(props: {
  contracts: Contract[]
  closeTimes: Map<string, number>
  loading: boolean
  onRetry?: () => void
  showSport: boolean
  sportsByKey: Record<string, SportInfo>
  refs: UpcomingMarketRef[]
}) {
  const { contracts, closeTimes, loading, onRetry, showSport, sportsByKey } =
    props
  const [showAll, setShowAll] = useState(false)
  const listId = useId()
  if (!loading && !onRetry && contracts.length === 0) return null
  const sportOf = new Map(props.refs.map((r) => [r.id, r.sport] as const))
  const closeTime = (c: Contract) => closeTimes.get(c.id) ?? c.closeTime ?? 0
  const sorted = orderBy(contracts, closeTime)
  const days = groupByDay(
    showAll ? sorted : sorted.slice(0, CLOSING_PREVIEW),
    closeTime
  )
  return (
    <Col className="gap-2">
      <Row className="items-baseline gap-2 px-1">
        <h2 className="text-ink-900 text-sm font-semibold">
          Closing this week
        </h2>
        {contracts.length > 0 && (
          <span className="text-ink-500 ml-auto text-xs tabular-nums">
            {contracts.length} {contracts.length === 1 ? 'market' : 'markets'}
          </span>
        )}
      </Row>
      {onRetry ? (
        <MarketLoadError refresh={onRetry} />
      ) : loading ? (
        <RowsSkeleton />
      ) : (
        <Col id={listId} className="gap-3">
          {days.map((day) => (
            <Col key={day.key} className="gap-1">
              <div className="flex items-baseline gap-2 px-1">
                <span className="text-ink-700 text-xs font-semibold">
                  {day.label}
                </span>
                <span className="text-ink-500 text-[11px]">
                  {dayjs(closeTime(day.items[0])).format('MMM D')}
                </span>
              </div>
              <Col className="border-ink-200 bg-canvas-0 divide-ink-100 divide-y rounded-lg border">
                {day.items.map((c) => {
                  const sport = sportOf.get(c.id)
                  return (
                    <RelatedMarketRow
                      key={c.id}
                      contract={c}
                      prefix={
                        <Col className="w-14 shrink-0 items-start gap-0.5 pt-0.5">
                          <span className="text-ink-900 text-xs font-medium tabular-nums">
                            {formatJustTime(closeTime(c)).replace(':00', '')}
                          </span>
                          {showSport && sport && (
                            <span
                              className="text-ink-400 max-w-full truncate text-[10px] font-semibold uppercase tracking-wide"
                              title={sportsByKey[sport]?.longLabel}
                            >
                              {sportsByKey[sport]?.label}
                            </span>
                          )}
                        </Col>
                      }
                    />
                  )
                })}
              </Col>
            </Col>
          ))}
        </Col>
      )}
      {!loading &&
        !onRetry &&
        !showAll &&
        contracts.length > CLOSING_PREVIEW && (
          <button
            type="button"
            aria-controls={listId}
            aria-expanded={false}
            onClick={() => setShowAll(true)}
            className="border-ink-200 text-primary-700 hover:bg-canvas-50 min-h-[44px] rounded-lg border px-3 py-2 text-sm font-medium"
          >
            Show all {contracts.length} closing this week
          </button>
        )}
    </Col>
  )
}

function RowsSkeleton() {
  return (
    <Col className="border-ink-200 bg-canvas-0 divide-ink-100 divide-y rounded-lg border">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="px-3 py-2.5">
          <div className="bg-ink-100 h-4 w-3/4 animate-pulse rounded" />
        </div>
      ))}
    </Col>
  )
}

function MarketSection(props: {
  title: string
  contracts: Contract[]
  loading: boolean
  seeAllHref: string
  /** Rows before "Show all"; every row when left out. */
  preview?: number
  /** Said when there's nothing; left out, an empty section hides. */
  empty?: string
}) {
  const { title, contracts, loading, seeAllHref, preview, empty } = props
  const [showAll, setShowAll] = useState(false)
  const listId = useId()
  if (!loading && contracts.length === 0 && !empty) return null
  const shown = preview && !showAll ? contracts.slice(0, preview) : contracts
  return (
    <Col className="border-ink-200 bg-canvas-0 gap-1 rounded-lg border">
      <Row className="items-center justify-between px-3 pb-1 pt-3">
        <h3 className="text-ink-900 text-sm font-semibold">{title}</h3>
        <Link
          href={seeAllHref}
          className="text-ink-500 hover:text-primary-700 flex items-center gap-1 text-xs"
        >
          See all <ArrowRightIcon className="h-3 w-3" />
        </Link>
      </Row>
      {loading ? (
        <Col className="gap-2 px-3 pb-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="bg-ink-100 h-8 animate-pulse rounded" />
          ))}
        </Col>
      ) : contracts.length === 0 ? (
        <p className="text-ink-500 px-3 pb-3 text-sm">{empty}</p>
      ) : (
        <Col id={listId} className="divide-ink-100 divide-y pb-1">
          {shown.map((c) => (
            <RelatedMarketRow key={c.id} contract={c} />
          ))}
        </Col>
      )}
      {!loading && shown.length < contracts.length && (
        <button
          type="button"
          aria-controls={listId}
          aria-expanded={false}
          onClick={() => setShowAll(true)}
          className="border-ink-100 text-primary-700 hover:bg-canvas-50 min-h-[44px] rounded-b-lg border-t px-3 text-sm font-medium"
        >
          Show all {contracts.length}
        </button>
      )}
    </Col>
  )
}

// Closes the Futures tab, and is all of it when a sport has nothing yet.
function MakeSportMarket(props: {
  sport: SportInfo | 'all'
  topicSlug: string | undefined
}) {
  const { sport, topicSlug } = props
  const label = sport === 'all' ? 'sports' : sport.label
  // /create reads its prefill from a JSON `params` query value; `rand`
  // replaces a saved draft and applies the topic, as duplicating does.
  const params = {
    q: '',
    description: '',
    visibility: 'public',
    groupSlugs: [topicSlug ?? 'sports-default'],
    rand: sport === 'all' ? 'sports' : sport.key.slice(0, 12),
  }
  return (
    <Row className="border-ink-200 bg-canvas-0 items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3">
      <Col className="min-w-0 gap-0.5">
        <span className="text-ink-900 text-sm font-semibold">
          Make your own {label} market
        </span>
        <span className="text-ink-500 text-xs">
          Futures, awards, props, side-bets: anything people can trade on.
        </span>
      </Col>
      <Link
        href={`/create?params=${encodeURIComponent(JSON.stringify(params))}`}
        className="bg-primary-600 hover:bg-primary-700 text-ink-0 flex shrink-0 items-center gap-1 rounded-md px-3 py-1.5 text-sm font-medium"
      >
        <PlusIcon className="h-4 w-4" /> Create
      </Link>
    </Row>
  )
}
