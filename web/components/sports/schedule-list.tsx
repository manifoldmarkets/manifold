import { ArrowDownIcon, ArrowUpIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import dayjs from 'dayjs'
import { ComponentProps, ReactNode, useEffect, useId, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  raceHeart,
  RaceSessionEvent,
  raceSessionEvents,
  raceSessionSearchText,
  RaceWeekend,
} from 'common/race-weekends'
import { ScheduleGame, SportInfo } from 'common/sports-schedule'
import { selectSpotlight } from 'common/sports-spotlight'
import { formatMoney } from 'common/util/format'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { GameRow, GameRowSkeleton } from 'web/components/sports/game-row'
import {
  LikeFor,
  RaceSessionCard,
} from 'web/components/sports/race-session-card'
import { RaceWeekendHero } from 'web/components/sports/race-weekend-hero'
import { SportsSpotlight } from 'web/components/sports/sports-spotlight'
import { LoadMoreUntilNotVisible } from 'web/components/widgets/visibility-observer'
import { useMeasureSize } from 'web/hooks/use-measure-size'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'
import { firebaseLogin } from 'web/lib/firebase/users'
import { BoardGrid } from './board-grid'
import { highlightLayout, TileKind } from './board-layout'
import { ClosingMarkets } from './closing-markets'
import type { EsportsChoice } from './esports-switch'
import { FeedFilter, GameFeedTools } from './game-feed-tools'
import { SearchAllMarkets } from './sports-market-sections'
import {
  countNoun,
  EventNoun,
  itemsNoun,
  pluralNoun,
  searchPlaceholder,
} from './sports-nouns'
import { useBoardQuery, useSearchText } from './sports-url-state'
import { useGameLikes } from './use-game-likes'
import { useGamePositions } from './use-game-positions'
import {
  GameStake,
  getGameStake,
  profitLabel,
  sumGameStakes,
} from './game-positions'
import {
  compareGameStartTime,
  scheduleDayKey,
  groupScheduleDays,
  compareGameVolume,
  selectFeaturedGame,
} from './game-feed-utils'

export { groupByDay } from './game-feed-utils'

/** A row of the feed: a game, or an F1 session listed like one. */
type FeedItem = ScheduleGame | RaceSessionEvent
const isSession = (item: FeedItem): item is RaceSessionEvent =>
  'session' in item

/**
 * A filterable board of live and upcoming games, grouped by local date.
 * Likes use the account's existing market reactions. Search covers loaded games; filtered
 * views expose pagination explicitly so an empty result is not a dead end.
 */
export function GameFeed(props: {
  navigationView?: 'schedule' | 'live'
  games: ScheduleGame[]
  loading: boolean
  hasMore: boolean
  loadMore: () => Promise<boolean>
  showLeague: boolean
  /**
   * F1 weekends: each live or upcoming session goes among the games like one
   * (a live one under "Live now", the rest under their day), and can be the
   * featured card.
   */
  raceWeekends?: RaceWeekend[]
  /**
   * Feature what's on next rather than the most traded: F1's sessions never
   * overlap, so its page leads with the next one.
   */
  featureNext?: boolean
  /**
   * The featured F1 weekend in full, with the timing tower and the day's
   * moves. Elsewhere it's compact, about the size of a featured game.
   */
  fullRaceHero?: boolean
  /**
   * Instead of one featured card, the spotlight: the most traded event of
   * each of the three busiest sports (the All sports page).
   */
  spotlight?: boolean
  /** Existing non-game markets on this schedule, with a link to Futures. */
  closing?: Omit<ComponentProps<typeof ClosingMarkets>, 'dateFilters'>
  /** Under the featured card while no filter is on: F1's title fight. */
  belowFeatured?: ReactNode
  /** Shown when there is nothing live or upcoming. */
  empty: ReactNode
  /**
   * Where the search and Filters controls go: the end of the page's tab row.
   * Null while that slot mounts; left out, they sit above the board.
   */
  toolsSlot?: HTMLElement | null
  /**
   * The sport a search that finds no loaded game offers to search every
   * market of. Left out, there's no such link.
   */
  searchScope?: SportInfo | 'all'
  /** What this page's events are called when there are none to go by. */
  noun?: EventNoun
  /** All sports' Esports choice, for the tools' button and Filters group. */
  esports?: EsportsChoice
}) {
  const {
    games,
    loading,
    hasMore,
    loadMore,
    showLeague,
    featureNext,
    fullRaceHero,
    spotlight,
    belowFeatured,
    empty,
    searchScope,
  } = props
  // The filters live in the URL (day, sort, show, q): a shared link opens
  // the same board, and Back comes back to it.
  const { state: board, update: setBoard } = useBoardQuery()
  const [query, setQuery] = useSearchText(board.q, (q) => setBoard({ q }))
  // The Show choices this view has: none on Live (it is the filter), Liked on
  // Schedule (My picks is its own tab), all of them without the tabs.
  const offered: FeedFilter[] =
    props.navigationView === 'live'
      ? []
      : props.navigationView === 'schedule'
      ? ['all', 'liked']
      : ['all', 'live', 'liked', 'mine']
  const filter: FeedFilter =
    props.navigationView === 'live'
      ? 'live'
      : offered.includes(board.show)
      ? board.show
      : 'all'
  const date = filter === 'live' ? 'all' : board.day
  const sort = board.sort
  const [featuredId, setFeaturedId] = useState<string>()
  const [spotlightIds, setSpotlightIds] = useState<string[]>([])
  const [view, setView] = usePersistentLocalState<'cards' | 'compact'>(
    'cards',
    'sports-game-view'
  )
  const active = games.filter(
    (game) => game.status === 'upcoming' || game.status === 'live'
  )
  const sessions = raceSessionEvents(props.raceWeekends ?? [])
  // Every market of the weekends, finished sessions too: the featured card's
  // pills reach them.
  const raceMarketIds = (props.raceWeekends ?? []).flatMap((w) =>
    w.sessions.flatMap((s) => s.markets.map((m) => m.id))
  )
  const likes = useGameLikes([
    ...active.map((game) => game.id),
    ...raceMarketIds,
  ])
  const likeFor: LikeFor = (ids, target) => {
    const { liked, change } = raceHeart(ids, target, (id) =>
      likes.liked.has(id)
    )
    return {
      liked,
      disabled: change.some((id) => likes.disabled(id)),
      toggle: () => change.forEach((id) => void likes.toggle(id)),
    }
  }
  const sessionLiked = (s: RaceSessionEvent) =>
    s.session.markets.some((m) => likes.liked.has(m.id))
  const positions = useGamePositions(active.map((game) => game.id))
  // One stake per game, marked to the live prices, shared by the cards, the
  // My bets filter and its totals so they can't disagree.
  const stakes: Record<string, GameStake> = {}
  for (const game of active) {
    const stake = getGameStake(game, positions.byGame[game.id])
    if (stake) stakes[game.id] = stake
  }
  const stakedCount = Object.keys(stakes).length
  const normalized = query.trim().toLowerCase()
  const hasFilters = filter !== 'all' || date !== 'all' || !!normalized
  const everything: FeedItem[] = [...active, ...sessions]
  const selectedFeatured = spotlight
    ? undefined
    : selectFeaturedGame(
        everything,
        featuredId,
        featureNext ? 'start' : 'volume'
      )
  useEffect(() => {
    if (selectedFeatured) setFeaturedId(selectedFeatured.id)
  }, [selectedFeatured?.id])
  // Kept across refreshes like the featured id: see selectSpotlight.
  const selectedSpotlight = spotlight
    ? selectSpotlight(everything, spotlightIds)
    : []
  const spotlightKey = selectedSpotlight.map((item) => item.id).join(',')
  useEffect(() => {
    if (spotlight) setSpotlightIds(selectedSpotlight.map((item) => item.id))
  }, [spotlightKey])
  const { elemRef, width = 0 } = useMeasureSize()
  // Changing the width or refreshing market refs must not move a game with
  // an open trade ticket between the day board and the featured section.
  const featuredItems: FeedItem[] =
    view === 'cards' && !hasFilters
      ? spotlight
        ? selectedSpotlight
        : selectedFeatured
        ? [selectedFeatured]
        : []
      : []
  const featured = featuredItems[0]
  const onSelectedDay = (item: FeedItem) =>
    date === 'all' || scheduleDayKey(item) === date
  const filteredGames = active.filter(
    (game) =>
      (filter !== 'live' || game.status === 'live') &&
      (filter !== 'liked' || likes.liked.has(game.id)) &&
      (filter !== 'mine' || !!stakes[game.id]) &&
      onSelectedDay(game) &&
      (!normalized ||
        `${game.home.name} ${game.home.shortName} ${game.away.name} ${game.away.shortName} ${game.league}`
          .toLowerCase()
          .includes(normalized))
  )
  // Sessions take the same filters as games, except My bets: positions don't
  // cover them yet. A session is liked when any of its markets is.
  const filteredSessions =
    filter === 'mine'
      ? []
      : sessions.filter(
          (s) =>
            (filter !== 'live' || s.status === 'live') &&
            (filter !== 'liked' || sessionLiked(s)) &&
            onSelectedDay(s) &&
            (!normalized || raceSessionSearchText(s).includes(normalized))
        )
  const filtered: FeedItem[] = [...filteredGames, ...filteredSessions].sort(
    sort === 'volume' ? compareGameVolume : compareGameStartTime
  )
  // A featured session brings its whole weekend: the featured card's pills
  // cover the other sessions, so they aren't listed again below.
  const featuredIds = new Set(featuredItems.map((item) => item.id))
  const featuredWeekendIds = new Set(
    featuredItems.filter(isSession).map((item) => item.weekend.id)
  )
  const listed = (item: FeedItem) =>
    !featuredIds.has(item.id) &&
    !(isSession(item) && featuredWeekendIds.has(item.weekend.id))
  // Live games always run in kickoff order, including in the Live filter.
  // Each section counts what's on it, the featured card's games included, so
  // Live now says what the Live tab does.
  const liveAll = filtered
    .filter((g) => g.status === 'live')
    .sort(compareGameStartTime)
  const live = liveAll.filter(listed)
  const days = groupScheduleDays(
    filtered.filter((g) => g.status === 'upcoming')
  ).map((day) => ({ ...day, listed: day.items.filter(listed) }))
  const dayPrefix = useId()
  const listedDays = days.filter((day) => day.listed.length > 0)
  const allDays = groupScheduleDays(everything)
  const layout = highlightLayout(width, featuredItems.length, allDays.length)
  // A day picked from a shared link that isn't loaded yet keeps its chip.
  const dayChoices = allDays.map((day) => ({ key: day.key, label: day.label }))
  if (date !== 'all' && !dayChoices.some((day) => day.key === date))
    dayChoices.push({ key: date, label: dayjs(date).format('dddd') })
  // Games, fights, races: a section of several kinds counts events.
  const pageNoun = itemsNoun(everything, props.noun)
  const plural = pluralNoun(pageNoun)
  const sectionNoun = (items: FeedItem[]) => itemsNoun(items, pageNoun)
  // Filters the visitor chose (the Live tab's own filter isn't one).
  const narrowed =
    (filter !== 'all' && props.navigationView !== 'live') ||
    date !== 'all' ||
    !!normalized
  // What the My bets filter adds up: the stake on each game it shows.
  const myStakes: GameStake[] =
    filter === 'mine'
      ? filteredGames.flatMap((game) => {
          const stake = stakes[game.id]
          return stake ? [stake] : []
        })
      : []
  const needsSignIn =
    (filter === 'liked' || filter === 'mine') && likes.user === null
  const reset = () => {
    setQuery('')
    setBoard({ q: '', day: 'all', show: 'all', sort: 'time' })
  }
  const filterOptions = (
    [
      { value: 'all', label: `All ${plural}`, count: everything.length },
      {
        value: 'live',
        label: 'Live',
        count: everything.filter((item) => item.status === 'live').length,
      },
      {
        value: 'liked',
        label: 'Liked',
        count: likes.loading
          ? undefined
          : active.filter((game) => likes.liked.has(game.id)).length +
            sessions.filter(sessionLiked).length,
      },
      {
        value: 'mine',
        label: 'My bets',
        count: positions.loading ? undefined : stakedCount,
      },
    ] as const
  ).filter((item) => offered.includes(item.value))
  const tools = (
    <GameFeedTools
      query={query}
      onQuery={setQuery}
      searchLabel={`Search ${plural}`}
      searchPlaceholder={searchPlaceholder(pageNoun)}
      filters={[...filterOptions]}
      filter={filter}
      onFilter={(next) => setBoard({ show: next, day: 'all' })}
      days={dayChoices}
      date={date}
      onDate={(day) => setBoard({ day })}
      showDates={filter !== 'live'}
      sort={sort}
      onSort={(next) =>
        setBoard({ sort: next === 'volume' ? 'volume' : 'time' })
      }
      sortDisabled={filter === 'live'}
      view={view}
      onView={setView}
      onReset={reset}
      esports={props.esports}
    />
  )
  const renderItem = (item: FeedItem) =>
    isSession(item) ? (
      <RaceSessionCard
        key={item.id}
        event={item}
        variant={view === 'compact' ? 'compact' : 'card'}
        showLeague={showLeague}
        likeFor={likeFor}
      />
    ) : (
      <GameRow
        key={item.id}
        game={item}
        variant={view === 'compact' ? 'compact' : 'card'}
        grouped={view === 'compact'}
        showLeague={showLeague}
        liked={likes.liked.has(item.id)}
        likeDisabled={likes.disabled(item.id)}
        onToggleLike={() => void likes.toggle(item.id)}
        stake={stakes[item.id]}
        onPositionsChange={() => void positions.refreshGame(item.id)}
      />
    )
  const renderItems = (items: FeedItem[]) =>
    view === 'compact' ? (
      <GameList>{items.map(renderItem)}</GameList>
    ) : (
      <BoardGrid
        tiles={items.map((item) => ({
          key: item.id,
          kind: tileKind(item),
          node: renderItem(item),
        }))}
      />
    )

  // The featured card: an F1 weekend, or a game's scoreboard. In the
  // spotlight it fills the height of the tallest.
  const renderHero = (item: FeedItem, fill = false) =>
    isSession(item) ? (
      <RaceWeekendHero
        key={item.id}
        event={item}
        compact={!fullRaceHero}
        likeFor={likeFor}
        fill={fill}
      />
    ) : (
      <GameRow
        key={item.id}
        variant="featured"
        spotlight={layout.showPicker}
        game={item}
        showLeague={showLeague}
        liked={likes.liked.has(item.id)}
        likeDisabled={likes.disabled(item.id)}
        onToggleLike={() => void likes.toggle(item.id)}
        stake={stakes[item.id]}
        onPositionsChange={() => void positions.refreshGame(item.id)}
        fill={fill}
      />
    )

  // The tools go in the page's slot (nothing while it mounts), or above the
  // board without one. In the slot they're the first thing every branch
  // below returns, so an open Filters stays open from one to the next.
  const slotTools = props.toolsSlot
    ? createPortal(tools, props.toolsSlot, 'tools')
    : null
  const inlineTools = props.toolsSlot === undefined && (
    <div className="flex justify-end">{tools}</div>
  )
  // All sports' tools can empty the board by themselves (esports is hidden
  // until the visitor shows it), so there they stay while more loads and when
  // nothing is left: the choice can be changed where the board is empty.
  const keepTools = !!props.esports

  if (loading && games.length === 0 && sessions.length === 0) {
    return (
      <>
        {keepTools && slotTools}
        <Col className="gap-2">
          <SectionHeader label="Up next" />
          <FeedSkeleton view={view} rows={4} />
        </Col>
      </>
    )
  }
  if (
    everything.length === 0 ||
    (props.navigationView === 'live' &&
      !everything.some((item) => item.status === 'live'))
  )
    // Nothing to search here; a search from a shared link can still be
    // cleared, or taken to the sport's markets.
    return (
      <>
        {(normalized || keepTools) && slotTools}
        {normalized ? (
          <Col className="gap-3">
            {inlineTools}
            {searchScope && (
              <SearchAllMarkets
                query={query}
                sport={searchScope}
                className="px-1"
              />
            )}
            {empty}
          </Col>
        ) : (
          empty
        )}
      </>
    )

  const content = (
    <div className="min-w-0">
      <Col className="min-w-0 gap-5">
        <div className="space-y-2 empty:hidden">
          {inlineTools}
          {narrowed && (
            <div
              className="text-ink-500 flex items-center justify-between gap-2 text-xs"
              role="status"
            >
              {filter === 'mine' && myStakes.length > 0 ? (
                <MyBetsSummary stakes={myStakes} />
              ) : (
                <span>
                  {filtered.length > 0 &&
                    countNoun(filtered.length, sectionNoun(filtered))}
                </span>
              )}
              {(props.navigationView !== 'live' || !!query) && (
                <button
                  type="button"
                  className="text-primary-700 min-h-[32px] shrink-0 whitespace-nowrap font-semibold"
                  onClick={reset}
                >
                  Reset filters
                </button>
              )}
            </div>
          )}
          {likes.error && (
            <p className="text-ink-500 text-xs" role="alert">
              Couldn't load your likes.
              <button
                type="button"
                className="text-primary-700 ml-2 underline"
                onClick={() => void likes.refresh()}
              >
                Retry
              </button>
            </p>
          )}
          {positions.error && (
            <p className="text-ink-500 text-xs" role="alert">
              Couldn't load your bets.
              <button
                type="button"
                className="text-primary-700 ml-2 underline"
                onClick={() => void positions.refresh()}
              >
                Retry
              </button>
            </p>
          )}
        </div>
        {featured && (
          <div
            ref={elemRef}
            className="grid min-w-0 auto-cols-fr grid-flow-col gap-3"
          >
            {spotlight ? (
              <SportsSpotlight
                items={featuredItems}
                showPicker={layout.showPicker}
                renderHero={(item) => renderHero(item, true)}
              />
            ) : (
              renderHero(featured, !!props.closing)
            )}
            {layout.markets === 'beside' && props.closing && (
              <ClosingMarkets
                {...props.closing}
                dateFilters={
                  <section className="border-ink-200 bg-canvas-0 flex min-w-0 flex-col rounded-xl border">
                    <h2 className="text-ink-900 px-4 pt-3 text-sm font-semibold">
                      Filter by date
                    </h2>
                    <div className="divide-ink-100 grid flex-1 divide-y">
                      {allDays.slice(0, 4).map((day) => (
                        <button
                          key={day.key}
                          type="button"
                          onClick={() => setBoard({ day: day.key })}
                          className="hover:bg-canvas-50 text-primary-700 flex items-center justify-between gap-2 px-4 py-3 text-sm font-medium"
                        >
                          {day.label}, {dayjs(day.key).format('MMM D')}
                          <span className="text-ink-600 text-xs">
                            {countNoun(
                              day.items.length,
                              sectionNoun(day.items)
                            )}
                            {hasMore && ' loaded'}
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>
                }
              />
            )}
          </div>
        )}
        {!hasFilters && belowFeatured}
        {filtered.length === 0 && (
          <div className="border-ink-200 rounded-xl border border-dashed px-5 py-8 text-center">
            <h3 className="text-ink-900 font-semibold">
              {filter === 'liked'
                ? !likes.user && !likes.loading
                  ? `Sign in to see your liked ${plural}`
                  : likes.error
                  ? 'Your likes are unavailable'
                  : likes.loading
                  ? `Loading your liked ${plural}…`
                  : `No liked ${plural} here yet`
                : filter === 'mine'
                ? needsSignIn
                  ? 'Sign in to see your bets'
                  : positions.error
                  ? 'Your bets are unavailable'
                  : positions.loading
                  ? 'Loading your bets…'
                  : `No bets on these ${plural} yet`
                : normalized
                ? `No ${plural} match "${query.trim()}"`
                : filter === 'live'
                ? 'Nothing live right now'
                : 'Nothing matches'}
            </h3>
            <p className="text-ink-500 mt-1 text-sm">
              {filter === 'liked'
                ? `Heart a ${pageNoun} to add it to your Manifold likes.`
                : filter === 'mine'
                ? 'Tap a price to back a team. Your picks and open orders show up here.'
                : normalized && hasMore
                ? `Only the ${plural} loaded so far are searched.`
                : 'Try another date, name, or filter.'}
            </p>
            {normalized && searchScope && (
              <SearchAllMarkets
                query={query}
                sport={searchScope}
                className="mt-2"
              />
            )}
            {(props.navigationView !== 'live' || !!query) && (
              <div>
                <button
                  type="button"
                  onClick={needsSignIn ? firebaseLogin : reset}
                  className="text-primary-700 mt-1 min-h-[40px] text-sm font-bold"
                >
                  {needsSignIn ? 'Sign in' : `Show all ${plural}`}
                </button>
              </div>
            )}
          </div>
        )}
        {live.length > 0 && (
          <Col className="gap-2">
            <SectionHeader
              label="Live now"
              count={liveAll.length}
              unit={sectionNoun(liveAll)}
              plural={pluralNoun(sectionNoun(liveAll))}
              accent
            />
            {renderItems(live)}
          </Col>
        )}
        {featured && layout.markets === 'below' && props.closing && (
          <ClosingMarkets {...props.closing} />
        )}
        {listedDays.map((day, index) => (
          <Col key={day.key} className="gap-2">
            {layout.showPicker && featured && listedDays.length > 1 ? (
              <div className="flex items-center gap-2 px-1">
                <h2
                  id={dayPrefix + day.key}
                  tabIndex={-1}
                  className="text-ink-900 scroll-mt-40 text-base font-semibold focus:outline-none"
                >
                  {day.label}, {dayjs(day.key).format('MMM D')}
                </h2>
                <span className="text-ink-600 text-xs">
                  {countNoun(day.items.length, sectionNoun(day.items))}
                </span>
                <div className="bg-ink-100 mx-2 h-px flex-1" />
                {[listedDays[index - 1], listedDays[index + 1]].map(
                  (target, i) => {
                    if (!target) return null
                    const Icon = i ? ArrowDownIcon : ArrowUpIcon
                    return (
                      <button
                        key={target.key}
                        type="button"
                        aria-label={`Jump to ${dayjs(target.key).format(
                          'dddd, MMM D'
                        )}`}
                        onClick={() => {
                          const el = document.getElementById(
                            dayPrefix + target.key
                          )
                          el?.focus({ preventScroll: true })
                          el?.scrollIntoView({ block: 'start' })
                        }}
                        className="hover:bg-primary-50 text-primary-700 flex min-h-[32px] items-center gap-1 rounded-lg px-2 text-xs font-semibold"
                      >
                        {dayjs(target.key).format('ddd, MMM D')}
                        <Icon aria-hidden className="h-3.5 w-3.5" />
                      </button>
                    )
                  }
                )}
              </div>
            ) : (
              <SectionHeader
                label={day.label}
                sublabel={dayjs(day.key).format('MMM D')}
                count={day.items.length}
                unit={sectionNoun(day.items)}
                plural={pluralNoun(sectionNoun(day.items))}
              />
            )}
            {renderItems(day.listed)}
          </Col>
        ))}
        {hasMore && filter !== 'live' ? (
          <>
            {hasFilters ? (
              <button
                type="button"
                onClick={() => void loadMore()}
                className="text-primary-700 border-ink-200 rounded-lg border p-3 text-sm font-semibold"
              >
                Load more {plural} to search
              </button>
            ) : (
              <>
                <LoadMoreUntilNotVisible loadMore={loadMore} />
                <FeedSkeleton view={view} rows={2} />
              </>
            )}
          </>
        ) : (
          <p className="text-ink-400 px-1 text-center text-xs">
            {filter === 'live'
              ? `All live ${plural}`
              : `All upcoming ${plural}`}{' '}
            · Times shown in your local time zone
          </p>
        )}
      </Col>
    </div>
  )
  return (
    <>
      {slotTools}
      {content}
    </>
  )
}

/** The My bets filter's totals: games, mana in, current value and profit. */
function MyBetsSummary(props: { stakes: GameStake[] }) {
  const totals = sumGameStakes(props.stakes)
  const profit = profitLabel(totals.profit)
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
      <span>
        {totals.games} {totals.games === 1 ? 'game' : 'games'}
      </span>
      {totals.invested > 0 && (
        <>
          <span aria-hidden>·</span>
          <span>{formatMoney(totals.invested)} in</span>
          <span aria-hidden>·</span>
          <span>Worth {formatMoney(totals.value)}</span>
          <span className={clsx('font-semibold', profit.className)}>
            {profit.text}
          </span>
        </>
      )}
      {totals.openOrders > 0 && (
        <>
          <span aria-hidden>·</span>
          <span>
            {totals.openOrders} open{' '}
            {totals.openOrders === 1 ? 'order' : 'orders'}
          </span>
        </>
      )}
    </span>
  )
}

/**
 * The compact view's rows, in one box with a line between each. On a phone
 * it's edge to edge, with no box at the sides: the rows get the width.
 */
export function GameList(props: { children: ReactNode }) {
  return (
    <div className="bg-canvas-0 border-ink-200 divide-ink-200 -mx-3 min-w-0 divide-y border-y sm:mx-0 sm:rounded-xl sm:border">
      {props.children}
    </div>
  )
}

function FeedSkeleton(props: { view: 'cards' | 'compact'; rows: number }) {
  const { view, rows } = props
  const items = Array.from({ length: rows }, (_, i) => (
    <GameRowSkeleton key={i} variant={view === 'cards' ? 'card' : 'compact'} />
  ))
  return view === 'compact' ? (
    <GameList>{items}</GameList>
  ) : (
    <BoardGrid
      tiles={items.map((node, i) => ({ key: String(i), kind: 'game', node }))}
    />
  )
}

/** A feed item's tile on the card board. */
const tileKind = (item: FeedItem): TileKind =>
  isSession(item) ? 'session' : item.draw ? 'three-way' : 'game'

export function SectionHeader(props: {
  label: string
  sublabel?: string
  count?: number
  /** Noun for the count: "game" (default) or "market". */
  unit?: string
  /** The noun's plural, when it isn't the noun and an s ("matches"). */
  plural?: string
  accent?: boolean
}) {
  const { label, sublabel, count, accent, unit = 'game' } = props
  const plural = props.plural ?? `${unit}s`
  return (
    <Row className="flex-wrap items-baseline gap-x-2 gap-y-1 px-1">
      {accent && (
        <span className="h-2 w-2 translate-y-[-1px] animate-pulse rounded-full bg-red-500" />
      )}
      <h2
        className={clsx(
          'text-sm font-semibold',
          accent ? 'text-red-600' : 'text-ink-900'
        )}
      >
        {label}
      </h2>
      {sublabel && <span className="text-ink-500 text-xs">{sublabel}</span>}
      {count !== undefined && (
        <span className="text-ink-500 ml-auto whitespace-nowrap text-xs">
          {count} {count === 1 ? unit : plural}
        </span>
      )}
    </Row>
  )
}
