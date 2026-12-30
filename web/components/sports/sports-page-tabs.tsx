import clsx from 'clsx'
import { uniqBy } from 'lodash'
import Link from 'next/link'
import { useRouter } from 'next/router'
import {
  ComponentProps,
  CSSProperties,
  ReactNode,
  useEffect,
  useState,
} from 'react'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { raceSessionEvent } from 'common/race-weekends'
import { ScheduleGame, UpcomingMarketRef } from 'common/sports-schedule'
import {
  ControlledTabs,
  QueryUncontrolledTabs,
  Tab,
} from 'web/components/layout/tabs'
import TrophyIcon from 'web/lib/icons/trophy-icon.svg'
import { useHidesBlocked } from './blocked-topics'
import { EsportsSwitch } from './esports-switch'
import { GameFeed } from './schedule-list'
import { SportFutures } from './sports-market-sections'
import {
  hasSportsResult,
  matchesGameLeague,
  sportsLeague,
  sportsView,
  sportsViewHref,
  SPORTS_VIEWS,
} from './sports-navigation'
import { pluralNoun, sportNoun } from './sports-nouns'
import { SportsPicks } from './sports-picks'
import { SportsResults } from './sports-results'
import { SportMarkets } from './sports-shell'
import styles from './sports-navigation.module.css'

type Feed = ComponentProps<typeof GameFeed>
type Markets = ComponentProps<typeof SportMarkets>

/** The Futures tab was "All markets" (`tab=markets`) until December 2026. */
const LEGACY_FUTURES_TAB = 'markets'

export function SportsPageTabs(props: {
  feed: Feed
  markets: Markets
  results?: ScheduleGame[]
  topicTabs: Tab[]
  trackingName: string
  sportKey: string
  /** The page topic's Follow / Block menu, at the end of the toolbar. */
  follow?: ReactNode
}) {
  const { feed, markets, topicTabs, trackingName } = props
  const router = useRouter()
  const hides = useHidesBlocked()
  // The toolbar: the open tab's search, Filters and layout go in the slot,
  // then the Leaderboards button and the Follow / Block menu. From 768px
  // it's the end of the tab row; narrower it's a row of its own under it.
  const [toolsSlot, setToolsSlot] = useState<HTMLDivElement | null>(null)
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const toolsWidth = useElementWidth(toolbar)
  // On Leaderboards no tab is selected, which leaves the row no focus stop:
  // the first tab keeps one, so Tab still reaches the row.
  const [tabRow, setTabRow] = useState<HTMLDivElement | null>(null)
  const noTabSelected = router.query.tab === 'leaderboards'
  useEffect(() => {
    const first = tabRow?.querySelector<HTMLElement>('[role="tab"]')
    if (!noTabSelected || !first) return
    first.tabIndex = 0
    return () => {
      first.tabIndex = first.getAttribute('aria-selected') === 'true' ? 0 : -1
    }
  }, [noTabSelected, tabRow])
  const legacyTab = router.query.tab === LEGACY_FUTURES_TAB
  useEffect(() => {
    if (isSportsBdlEnabled() && router.isReady && legacyTab)
      void router.replace(withTab(router.asPath, 'futures'), undefined, {
        shallow: true,
        scroll: false,
      })
  }, [router.isReady, legacyTab])
  const sport = props.sportKey
  if (!isSportsBdlEnabled()) {
    const all = sport === 'all'
    return (
      <QueryUncontrolledTabs
        trackingName={trackingName}
        tabs={[
          {
            title: all ? 'Upcoming' : 'Games',
            queryString: all ? 'upcoming' : 'games',
            content: (
              <div className="pt-3">
                <GameFeed {...feed} />
              </div>
            ),
          },
          {
            title: 'Markets',
            queryString: 'markets',
            content: (
              <div className="pt-3">
                <SportMarkets {...markets} />
              </div>
            ),
          },
          ...topicTabs,
        ]}
      />
    )
  }
  const view = sportsView(
    legacyTab ? 'futures' : router.query.tab,
    router.query.sport
  )
  const league = sportsLeague(router.query.league)
  const tabHref = (next: typeof view) =>
    sportsViewHref(sport, next, router.query.league)
  const games = feed.games.filter((g) => matchesGameLeague(g, league))
  const weekends =
    league === undefined || league === 'f1' ? feed.raceWeekends ?? [] : []
  const refs = markets.upcoming.filter(
    (r) =>
      league === undefined || (league !== null && r.sportsLeagueKey === league)
  )
  const results = uniqBy([...games, ...(props.results ?? [])], 'id').filter(
    (g) =>
      hasSportsResult(g) && matchesGameLeague(g, league) && !hides(g.groupSlugs)
  )
  // An F1 session with a result goes with the results, while its weekend is
  // still on. (One that's only closed has none yet.)
  const finishedSessions = weekends.flatMap((w) =>
    w.sessions
      .filter(
        (s) => s.status === 'finished' && s.markets.some((m) => m.isResolved)
      )
      .map((s) => raceSessionEvent(w, s))
  )
  // Fights for MMA, races for F1; a league picked says which.
  const noun = sportNoun(league ? BDL_LEAGUES[league].sportKey : sport)
  const scopedMarkets = (
    <SportMarkets {...markets} upcoming={refs} league={league} />
  )
  const raceRefs: UpcomingMarketRef[] = weekends.flatMap((w) =>
    w.sessions.flatMap((s) =>
      s.markets.map((m) => ({
        id: m.id,
        sport: w.sport,
        sportsLeagueKey: 'f1' as const,
        closeTime: s.closeTime,
      }))
    )
  )
  const allRefs = uniqBy([...refs, ...raceRefs], 'id')
  const leaderboards = topicTabs.find((t) => t.queryString === 'leaderboards')
  const onLeaderboards = view === 'leaderboards'
  // Mods' Topic tab joins the row while it's open.
  const extra =
    view === 'topic'
      ? topicTabs.find((t) => t.queryString === 'topic')
      : undefined
  // Schedule and Live are the game feed, whose tools have the Esports button
  // after Filters. On any other tab the toolbar has it, in the same place.
  const feedOpen =
    !extra &&
    !onLeaderboards &&
    league !== null &&
    view !== 'results' &&
    view !== 'picks' &&
    view !== 'futures'
  const content = () => {
    if (league === null)
      return <p>Unknown league. Select All leagues to see this sport.</p>
    if (view === 'results')
      return (
        <SportsResults
          key={`${sport}:${league}`}
          games={results}
          sessions={finishedSessions}
          loading={feed.loading}
          sport={markets.sport}
          noun={noun}
          toolsSlot={toolsSlot}
        />
      )
    if (view === 'picks')
      return (
        <SportsPicks
          games={uniqBy([...games, ...results], 'id')}
          markets={{ ...markets, upcoming: allRefs, league }}
          loading={feed.loading}
          hasMore={feed.hasMore}
          loadMore={feed.loadMore}
        />
      )
    if (view === 'futures')
      return (
        <SportFutures
          key={`${sport}:${league}`}
          sport={markets.sport}
          refs={refs}
          league={league}
          sportsByKey={markets.sportsByKey}
          enabled={markets.enabled}
          pinned={
            league === undefined || league === 'f1'
              ? feed.belowFeatured
              : undefined
          }
          toolsSlot={toolsSlot}
        />
      )
    return (
      <GameFeed
        key={`${sport}:${league}:${view}`}
        {...feed}
        toolsSlot={toolsSlot}
        navigationView={view === 'live' ? 'live' : 'schedule'}
        searchScope={markets.sport}
        noun={noun}
        // All sports leads with a spotlight, one event per sport;
        // a sport's page (or a league picked here) leads with its featured game.
        spotlight={
          sport === 'all' && view === 'schedule' && league === undefined
        }
        closing={
          view === 'schedule' && !feed.fullRaceHero && league !== 'f1'
            ? { refs, league, href: tabHref('futures') }
            : undefined
        }
        // F1 picked under All sports shows the weekend as Motorsport does:
        // the next one, in full.
        fullRaceHero={feed.fullRaceHero || league === 'f1'}
        featureNext={feed.featureNext || league === 'f1'}
        games={games}
        raceWeekends={weekends}
        belowFeatured={
          league === undefined || league === 'f1'
            ? feed.belowFeatured
            : undefined
        }
        empty={
          view === 'live' ? (
            <p>No {pluralNoun(noun)} live right now.</p>
          ) : league !== undefined ? (
            <>
              <p>No {pluralNoun(noun)} scheduled in this league.</p>
              {scopedMarkets}
            </>
          ) : (
            feed.empty
          )
        }
      />
    )
  }
  const liveCount =
    games.filter((game) => game.status === 'live').length +
    weekends.reduce(
      (total, weekend) =>
        total +
        weekend.sessions.filter((session) => session.status === 'live').length,
      0
    )
  const tabs: Tab[] = SPORTS_VIEWS.map(([key, title]) => ({
    title,
    titleElement:
      key === 'live' ? (
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="bg-scarlet-500 h-1.5 w-1.5 rounded-full"
          />
          {title}
          {!feed.loading && liveCount > 0 && (
            <span
              aria-hidden="true"
              className="text-ink-600 font-medium tabular-nums"
            >
              {liveCount}
            </span>
          )}
        </span>
      ) : key === 'picks' ? (
        // The row's tightest fit is a phone's, beside the tools.
        <span>
          <span className="sm:hidden">Picks</span>
          <span className="hidden sm:inline">{title}</span>
        </span>
      ) : undefined,
    queryString: key,
    content: null,
  }))
  if (extra) tabs.push(extra)
  // On Leaderboards no tab is selected: the trophy says where you are.
  const active = onLeaderboards
    ? -1
    : Math.max(
        0,
        tabs.findIndex((t) => t.queryString === view)
      )
  if (!extra && !onLeaderboards)
    tabs[active].content = (
      <div className="text-ink-700 grid min-w-0 gap-3 pt-3">{content()}</div>
    )
  const modTabs = topicTabs.filter(
    (t) => t !== extra && t.queryString !== 'leaderboards'
  )
  return (
    <>
      <div
        ref={setTabRow}
        className="relative -mt-3"
        style={
          toolsWidth
            ? ({ '--sports-tools': `${toolsWidth}px` } as CSSProperties)
            : undefined
        }
      >
        <ControlledTabs
          trackingName={trackingName}
          activeIndex={active}
          // In one row, the tabs end where the tools begin, so the last one
          // and the scroll arrow are never under them (until the tools are
          // measured, about their usual width). On a phone the tools' row
          // goes in the space under the tabs.
          className={clsx(
            styles.views,
            'mb-11 md:mb-0 md:mr-[var(--sports-tools,17rem)]'
          )}
          labelsParentClassName="gap-2.5 overscroll-x-contain sm:gap-[22px]"
          onClick={(key) => {
            const next = sportsView(key)
            if (view !== next)
              void router.push(tabHref(next), undefined, {
                shallow: true,
                scroll: false,
              })
          }}
          tabs={tabs}
        />
        <div
          ref={setToolbar}
          role="toolbar"
          aria-label="Search, filters, leaderboards and follow"
          // One row's height only: the tabs component renders its panels
          // inside this wrapper too, so the toolbar must not span them. It
          // sits under the sticky sports header (z-20).
          className="bg-canvas-0 md:border-ink-200 absolute inset-x-0 top-[45px] z-10 flex h-11 items-center gap-1 md:left-auto md:top-0 md:h-[45px] md:gap-0.5 md:border-b md:pl-1"
        >
          <div ref={setToolsSlot} className="flex min-w-0 items-center" />
          {feed.esports && !feedOpen && <EsportsSwitch {...feed.esports} />}
          <div className="flex-1 md:hidden" />
          <Link
            href={tabHref('leaderboards')}
            shallow
            scroll={false}
            aria-label="Leaderboards"
            aria-current={onLeaderboards ? 'page' : undefined}
            title="Leaderboards"
            className={clsx(
              'focus-visible:ring-primary-500 flex h-9 w-9 items-center justify-center rounded-lg outline-none focus-visible:ring-2',
              onLeaderboards
                ? 'bg-primary-50 text-primary-700'
                : 'text-ink-600 hover:bg-canvas-100'
            )}
          >
            <TrophyIcon className="h-[18px] w-[18px]" aria-hidden />
          </Link>
          {props.follow}
        </div>
      </div>
      {onLeaderboards &&
        (leaderboards ? (
          <div className="min-w-0">{leaderboards.content}</div>
        ) : (
          <p role="status" className="text-ink-500 pt-3 text-sm">
            Loading leaderboards…
          </p>
        ))}
      {modTabs.length > 0 && (
        <nav
          aria-label="Sport topic tools"
          className="flex flex-wrap gap-x-4 px-1"
        >
          {modTabs.map((t) => (
            <Link
              key={t.queryString}
              href={tabHref(sportsView(t.queryString))}
              shallow
              scroll={false}
              className="text-primary-700 flex min-h-[44px] items-center text-sm"
            >
              {t.title}
            </Link>
          ))}
        </nav>
      )}
    </>
  )
}

/** The URL with its `tab` set to `tab`; the rest of it as it was. */
function withTab(asPath: string, tab: string) {
  const hashAt = asPath.indexOf('#')
  const hash = hashAt < 0 ? '' : asPath.slice(hashAt)
  const url = new URL(
    hashAt < 0 ? asPath : asPath.slice(0, hashAt),
    'http://localhost'
  )
  url.searchParams.set('tab', tab)
  return url.pathname + url.search + hash
}

/** An element's rendered width, kept current as it changes. */
function useElementWidth(element: HTMLElement | null) {
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!element) return
    const measure = () =>
      setWidth(Math.ceil(element.getBoundingClientRect().width))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])
  return width
}
