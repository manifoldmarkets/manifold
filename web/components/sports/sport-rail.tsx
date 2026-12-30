import { ChevronDownIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { isEqual, uniq } from 'lodash'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect } from 'react'
import { BDL_LEAGUES, BdlLeagueKey } from 'common/bdl/leagues'
import {
  familyLeagues,
  sportLeague,
  sportsFamilies,
  sportsFamily,
} from 'common/sports-navigation-family'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import {
  AnySportKey,
  CURATED_SPORTS,
  SportInfo,
  sportPath,
  SportSelection,
  UpcomingMarketRef,
} from 'common/sports-schedule'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { Carousel } from 'web/components/widgets/carousel'
import DropdownMenu from 'web/components/widgets/dropdown-menu'
import { Row } from 'web/components/layout/row'
import { track } from 'web/lib/service/analytics'
import { SportNavIcon } from './sport-nav-icon'
import styles from './sports-navigation.module.css'
import {
  isFamilyLeagueList,
  leagueHref,
  leagueRailChoices,
  sportsLeague,
  sportsRailOrder,
  sportsView,
  sportsViewHref,
} from './sports-navigation'

// Tabs every sports page has. The first tab differs (Upcoming on /sports,
// Games on a sport), so switching sports from it opens the other one.
const SHARED_TABS = ['markets', 'leaderboards', 'topic']

/** Links between sports keep the open tab when the next page has it too. */
export function useSportHref() {
  const router = useRouter()
  const tab = router.query.tab
  const keep = typeof tab === 'string' && SHARED_TABS.includes(tab)
  return (sport: SportSelection) =>
    isSportsBdlEnabled()
      ? sportsViewHref(sport, sportsView(tab, router.query.sport))
      : sportPath(sport) + (keep ? `?tab=${tab}` : '')
}

/**
 * The page's leagues, each at its one URL (leagueHref). On a single-league
 * page (NBA) it's the family's row with that league picked, and All leagues
 * opens the family's page. The family's list is kept for the visit, so the
 * row holds still while a league loads. Nothing when there's no league to
 * pick.
 */
export function LeagueRail(props: {
  sport: SportSelection
  leagues: BdlLeagueKey[]
  liveCounts?: Partial<Record<BdlLeagueKey, number>>
  /** Every sport's leagues with games on (railLeagues), until the page's own. */
  seed?: BdlLeagueKey[]
  /** Leagues the row leaves out (esports, with All sports' switch off). */
  hide?: (league: BdlLeagueKey) => boolean
}) {
  const { sport, leagues, seed, hide } = props
  const { query } = useRouter()
  const family = sportsFamily(sport)
  const own = sportLeague(sport)
  const active = own ?? sportsLeague(query.league)
  const view = sportsView(query.tab, query.sport)
  const [lastSeen, setLastSeen] = usePersistentInMemoryState<BdlLeagueKey[]>(
    [],
    `sports-leagues-${family}`
  )
  const complete = isFamilyLeagueList(sport, leagues)
  useEffect(() => {
    if (complete && !isEqual(leagues, lastSeen)) setLastSeen(leagues)
  }, [complete, leagues.join()])
  const choices = leagueRailChoices(
    sport,
    leagues,
    active,
    lastSeen,
    seed,
    hide
  )
  // A sport with leagues keeps its row while they load ("All leagues" alone,
  // then the rest beside it), so the page under it doesn't jump.
  if (
    choices.length === 0 &&
    sport !== 'all' &&
    familyLeagues(family).length === 0
  )
    return null
  return (
    <nav aria-label="Leagues" className="min-w-0 flex-1">
      <Carousel
        className={styles.rail}
        revealActiveKey={active === null ? undefined : active ?? 'all'}
        labelsParentClassName="items-center gap-0.5 overscroll-x-contain sm:gap-[3px]"
        fadeEdges
        showArrowsOnHover
      >
        {[undefined, ...choices].map((key) => {
          const live =
            key && (view === 'schedule' || view === 'live')
              ? props.liveCounts?.[key]
              : undefined
          const href = key
            ? leagueHref(key, view)
            : sportsViewHref(sport === 'all' ? 'all' : family, view)
          return (
            <Link
              key={key ?? 'all'}
              href={href}
              // A league filter on this page needs no new page.
              shallow={href.split('?')[0] === sportPath(sport)}
              scroll={false}
              aria-current={active === key ? 'page' : undefined}
              title={key ? BDL_LEAGUES[key].label : undefined}
              className="group flex min-h-[44px] shrink-0 items-center whitespace-nowrap rounded-md text-xs focus-visible:outline-offset-[-2px]"
            >
              <span
                className={clsx(
                  'rounded-[5px] px-2 py-1.5 leading-tight sm:px-[9px]',
                  active === key
                    ? 'bg-canvas-50 text-ink-1000 font-bold'
                    : 'text-ink-600 group-hover:bg-ink-50 group-hover:text-ink-1000 font-medium'
                )}
              >
                {key ? BDL_LEAGUES[key].shortLabel : 'All leagues'}
                {!!live && (
                  <span className="text-scarlet-600 ml-1.5 hidden items-center gap-1 tabular-nums sm:inline-flex">
                    <span
                      aria-hidden
                      className="bg-scarlet-500 h-1.5 w-1.5 rounded-full"
                    />
                    {live}
                    <span className="sr-only"> live</span>
                  </span>
                )}
              </span>
            </Link>
          )
        })}
      </Carousel>
    </nav>
  )
}

/**
 * The sports navigation: "All" opens the upcoming feed, every other chip its
 * sport's page. Sports with games on come first and carry their game count.
 */
export function SportRail(props: {
  sports: SportInfo[]
  selected: SportSelection
  counts: Partial<Record<AnySportKey, number>>
  /** Whether `sports` and `counts` have loaded, rather than defaults. */
  loaded?: boolean
  /** Community markets closing soon: their sports join the rail. */
  upcoming?: readonly Pick<UpcomingMarketRef, 'sport' | 'sportsLeagueKey'>[]
  className?: string
}) {
  if (isSportsBdlEnabled()) return <FamilyRail {...props} />
  return <PlainRail {...props} />
}

/**
 * The rail with the new navigation: a chip per family, All sports pinned at
 * its start, and the sports with official games or community markets on.
 * Every other sport is in More, which lists them all in the rail's order.
 * The chips never reorder within a visit (sportsRailOrder); until the rail's
 * data loads, the default chips hold its place unseen.
 */
function FamilyRail(props: Parameters<typeof SportRail>[0]) {
  const { className, loaded, upcoming } = props
  const hrefFor = useSportHref()
  const families = sportsFamilies(
    loaded ? props.sports : CURATED_SPORTS
  ).filter((s) => s.key !== 'other')
  const byKey = new Map(families.map((s) => [s.key, s]))
  const selected = sportsFamily(props.selected)
  const keys = families.map((s) => s.key)
  const withGames = new Set(
    Object.entries(props.counts).flatMap(([key, count]) =>
      (count ?? 0) > 0 ? [sportsFamily(key)] : []
    )
  )
  const withMarkets = new Set(
    (upcoming ?? []).map((m) => sportsFamily(m.sport, m.sportsLeagueKey))
  )
  const active = uniq([
    ...keys.filter((k) => withGames.has(k)),
    ...keys.filter((k) => withMarkets.has(k)),
  ])
  const [shownBefore, setShown] = usePersistentInMemoryState<
    string[] | undefined
  >(undefined, 'sports-rail-shown')
  const order = sportsRailOrder({
    sports: keys,
    active,
    shown: shownBefore,
    selected,
  })
  useEffect(() => {
    if (loaded && !isEqual(order.shown, shownBefore)) setShown(order.shown)
  }, [loaded, order.shown.join()])
  // Before the data, the curated sports in their usual order, unseen: the
  // links are in the page, and nothing moves when the real chips arrive.
  const chips = loaded ? order.rail : keys

  return (
    <Row className={clsx('w-full items-center', className)}>
      <Row className="border-ink-200 shrink-0 items-center border-r pr-1 sm:pr-1.5">
        <SportChip
          sport="all"
          href={hrefFor('all')}
          active={selected === 'all'}
          label="All sports"
        />
      </Row>
      <Carousel
        className={clsx('min-w-0 flex-1', styles.rail)}
        role="navigation"
        aria-label="Sports"
        revealActiveKey={loaded ? selected : undefined}
        labelsParentClassName={clsx(
          // Leave the arrow's width before snapped chips. The first chip
          // then rests at scrollLeft 0 instead of snapping past the padding.
          'items-center gap-px overscroll-x-contain scroll-pl-6 pl-1 sm:gap-[5px] sm:pl-1.5',
          !loaded && 'invisible'
        )}
        fadeEdges
        showArrowsOnHover
      >
        {chips.map((key) => {
          const s = byKey.get(key)
          return (
            s && (
              <SportChip
                key={s.key}
                sport={s.key}
                href={hrefFor(s.key)}
                active={selected === s.key}
                label={s.label}
              />
            )
          )
        })}
      </Carousel>
      <DropdownMenu
        className="border-ink-200 ml-1 shrink-0 border-l"
        buttonClass="hover:bg-ink-50 h-11 min-w-[44px] justify-center gap-1 rounded-md px-2 text-sm font-semibold text-ink-600"
        buttonContent={
          <>
            <span className="sr-only sm:not-sr-only">More</span>
            <span className="sr-only"> sports</span>
            <ChevronDownIcon className="h-4 w-4" />
          </>
        }
        anchor={{ to: 'bottom end', gap: 8, padding: 8 }}
        menuWidth="w-56"
        menuItemsClass="!max-h-[60vh] overflow-y-auto"
        selectedItemName={selected}
        items={[
          { key: 'all', label: 'All sports' },
          ...order.more.flatMap((key) => {
            const s = byKey.get(key)
            return s ? [s] : []
          }),
        ].map((s) => ({
          name: s.key,
          isLink: true,
          linkProps: {
            href: hrefFor(s.key),
            'aria-current': selected === s.key ? 'page' : undefined,
            onClick: () => track('sports rail select', { sport: s.key }),
          },
          icon: <SportNavIcon sport={s.key} />,
          buttonContent: <span>{s.label}</span>,
        }))}
      />
    </Row>
  )
}

/** The rail without the new navigation: a chip per sport, as before. */
function PlainRail(props: Parameters<typeof SportRail>[0]) {
  const { className, sports, selected, counts } = props
  const hrefFor = useSportHref()
  const visibleSports = sports.filter(
    (s) =>
      s.groupIds.length > 0 || (counts[s.key] ?? 0) > 0 || s.key === selected
  )
  const withGames = visibleSports.filter((s) => (counts[s.key] ?? 0) > 0)
  const withoutGames = visibleSports.filter(
    (s) => !(counts[s.key] ?? 0) && s.key !== 'other'
  )
  const totalGames = Object.values(counts).reduce<number>(
    (a, b) => a + (b ?? 0),
    0
  )
  const ordered = [...withGames, ...withoutGames]

  return (
    <Row className={clsx('w-full items-center', className)}>
      <Row className="bg-canvas-0 relative z-10 shrink-0 gap-1.5 py-2 pr-1.5">
        <SportChip
          sport="all"
          href={hrefFor('all')}
          active={selected === 'all'}
          emoji="🏟️"
          label="All"
          count={totalGames || undefined}
        />
        <div className="bg-ink-200 my-auto h-5 w-px shrink-0" />
      </Row>
      <Carousel
        className="min-w-0 flex-1"
        labelsParentClassName="gap-1.5 py-2"
        fadeEdges
        showArrowsOnHover
      >
        {withGames.map((s) => (
          <SportChip
            key={s.key}
            sport={s.key}
            href={hrefFor(s.key)}
            active={selected === s.key}
            emoji={s.emoji}
            label={s.label}
            count={counts[s.key]}
          />
        ))}
        {withGames.length > 0 && withoutGames.length > 0 && (
          <div className="bg-ink-200 mx-1 my-auto h-5 w-px shrink-0" />
        )}
        {withoutGames.map((s) => (
          <SportChip
            key={s.key}
            sport={s.key}
            href={hrefFor(s.key)}
            active={selected === s.key}
            emoji={s.emoji}
            label={s.label}
          />
        ))}
      </Carousel>
      <DropdownMenu
        className="ml-1.5 shrink-0"
        buttonClass="border-ink-200 bg-canvas-0 hover:bg-canvas-50 min-h-[40px] gap-1 rounded-md border px-2 text-xs font-medium"
        buttonContent={
          <>
            <span>All sports</span>
            <ChevronDownIcon className="h-4 w-4" />
          </>
        }
        anchor={{ to: 'bottom end', gap: 8, padding: 8 }}
        menuWidth="w-56"
        menuItemsClass="!max-h-[60vh] overflow-y-auto"
        selectedItemName={selected}
        items={[
          { key: 'all', label: 'All sports', emoji: '🏟️' },
          ...ordered,
        ].map((s) => ({
          name: s.key,
          isLink: true,
          linkProps: {
            href: hrefFor(s.key),
            'aria-current': selected === s.key ? 'page' : undefined,
            onClick: () => track('sports rail select', { sport: s.key }),
          },
          icon: <span aria-hidden>{s.emoji}</span>,
          buttonContent: <span>{s.label}</span>,
        }))}
      />
    </Row>
  )
}

function SportChip(props: {
  sport: SportSelection
  href: string
  active: boolean
  label: string
  emoji?: string
  count?: number
}) {
  const { sport, href, active, label, emoji, count } = props
  if (isSportsBdlEnabled())
    return (
      <Link
        href={href}
        aria-current={active ? 'page' : undefined}
        onClick={() => track('sports rail select', { sport })}
        className="group flex min-h-[44px] shrink-0 snap-start items-center whitespace-nowrap rounded-md focus-visible:outline-offset-[-2px]"
      >
        <span
          className={clsx(
            'flex h-[34px] items-center gap-[5px] rounded-[7px] px-2.5 text-[13px] sm:h-[37px] sm:gap-[7px] sm:px-3 sm:text-sm',
            active
              ? 'bg-ink-1000 text-canvas-0 font-bold'
              : 'text-ink-600 group-hover:bg-ink-50 group-hover:text-ink-1000 font-semibold'
          )}
        >
          <SportNavIcon sport={sport} />
          {label}
        </span>
      </Link>
    )
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      onClick={() => track('sports rail select', { sport })}
      className={clsx(
        'flex shrink-0 snap-start items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-sm font-medium transition-colors',
        active
          ? 'border-ink-900 bg-ink-900 text-ink-0'
          : 'border-ink-200 bg-canvas-0 text-ink-700 hover:border-ink-400 hover:bg-canvas-50'
      )}
    >
      {emoji && <span className="text-base leading-none">{emoji}</span>}
      <span>{label}</span>
      {count !== undefined && count > 0 && (
        <span
          className={clsx(
            'rounded-full px-1.5 text-[11px] font-semibold tabular-nums',
            active ? 'bg-ink-0/20 text-ink-0' : 'bg-ink-100 text-ink-600'
          )}
        >
          {count}
        </span>
      )}
    </Link>
  )
}
