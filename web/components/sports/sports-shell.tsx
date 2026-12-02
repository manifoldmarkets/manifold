import { PlusIcon } from '@heroicons/react/solid'
import { sortBy } from 'lodash'
import Link from 'next/link'
import { ComponentProps, ReactNode } from 'react'
import type { BdlLeagueKey } from 'common/bdl/leagues'
import {
  AnySportKey,
  CURATED_SPORTS,
  SportInfo,
  sportPath,
  SportSelection,
  UpcomingMarketRef,
} from 'common/sports-schedule'
import { Col } from 'web/components/layout/col'
import { Page } from 'web/components/layout/page'
import { Row } from 'web/components/layout/row'
import { SEO } from 'web/components/SEO'
import { SportsRailData } from 'web/hooks/use-sports-schedule'
import { HideBlockedTopics, HidesBlocked } from './blocked-topics'
import { LeagueRail, SportRail } from './sport-rail'
import { SportsMarketSections } from './sports-market-sections'
import { UpcomingMarkets } from './upcoming-markets'

/**
 * The frame every sports page shares: the sport navigation is the header
 * (sticky), with a responsive game board or market columns under it. The page
 * title is for screen readers and search engines only. Beside the sidebar it
 * takes the right margin too (10 of the site's 12 columns, as a market page
 * does from xl): there's no right column here, and the board fits three games
 * across from about 1200px.
 */
export function SportsShell(props: {
  selected: SportSelection
  rail: SportsRailData | undefined
  leagues?: BdlLeagueKey[]
  heading: ReactNode
  /** Leaves blocked topics' markets out of the lists (useBlockedTopicFilter). */
  hides?: HidesBlocked
  seo: ComponentProps<typeof SEO>
  trackPageView: string
  children: ReactNode
}) {
  const { selected, rail, heading, hides, seo, trackPageView, children } = props
  return (
    <Page trackPageView={trackPageView} className="min-w-0 lg:col-span-10">
      <SEO {...seo} />
      <Col className="w-full min-w-0 gap-3 px-3 sm:px-6">
        <h1 className="sr-only">{heading}</h1>
        <div className="bg-canvas-0 border-ink-100 sticky top-0 z-20 -mx-3 border-b px-3 sm:-mx-6 sm:px-6">
          <SportRail
            sports={rail?.sports ?? CURATED_SPORTS}
            selected={selected}
            counts={rail?.counts ?? {}}
          />
          {props.leagues && (
            <LeagueRail sport={selected} leagues={props.leagues} />
          )}
        </div>

        {hides ? (
          <HideBlockedTopics hides={hides}>{children}</HideBlockedTopics>
        ) : (
          children
        )}

        <p className="text-ink-400 px-1 pb-2 pt-4 text-[11px]">
          Times are in your local time zone. Official markets are created by
          @ManifoldSports; community markets are created by other users. Check
          each market's rules for how it resolves.
        </p>
      </Col>
    </Page>
  )
}

/**
 * Everything that isn't a game row: this week's other markets (props,
 * side-bets, events), what's trending, and the season-long futures.
 */
export function SportMarkets(props: {
  sport: SportInfo | 'all'
  upcoming: UpcomingMarketRef[]
  sportsByKey: Record<string, SportInfo>
  enabled: boolean
  league?: BdlLeagueKey | null
}) {
  const { sport, upcoming, sportsByKey, enabled } = props
  return (
    // One column: in the site's standard 7-of-12 page column, a split would
    // leave each side about a phone's width, which the binary "Bet Yes / Bet
    // No" rows don't fit.
    <Col className="min-w-0 gap-6">
      <UpcomingMarkets
        key={sport === 'all' ? 'all' : sport.key}
        refs={upcoming}
        league={props.league}
        sport={sport === 'all' ? 'all' : sport.key}
        showSport={sport === 'all'}
        sportsByKey={sportsByKey}
      />
      {props.league === undefined && (
        <SportsMarketSections
          sport={sport}
          enabled={enabled}
          className="min-w-0"
        />
      )}
      <MakeAMarket sport={sport} />
    </Col>
  )
}

// Closes the Markets tab, and is all of it when a sport has nothing yet.
function MakeAMarket(props: { sport: SportInfo | 'all' }) {
  const { sport } = props
  const label = sport === 'all' ? 'sports' : sport.label
  // /create reads its prefill from a JSON `params` query value; `rand`
  // replaces a saved draft and applies the topic, as duplicating does.
  const slug = sport === 'all' ? 'sports-default' : sport.slug
  const params = {
    q: '',
    description: '',
    visibility: 'public',
    groupSlugs: [slug ?? 'sports-default'],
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

/** Nothing live or upcoming: say so, and point at sports that do have games. */
export function NoGames(props: {
  sport?: SportInfo
  sports: SportInfo[]
  counts: Partial<Record<AnySportKey, number>>
  /** Games are on, but every one is in a topic the visitor blocked. */
  allBlocked?: boolean
}) {
  const { sport, sports, counts, allBlocked } = props
  const others = sortBy(
    sports.filter((s) => s.key !== sport?.key && (counts[s.key] ?? 0) > 0),
    (s) => -(counts[s.key] ?? 0)
  ).slice(0, 4)
  return (
    <Col className="border-ink-200 bg-canvas-0 gap-1.5 rounded-lg border px-4 py-4">
      <span className="text-ink-900 text-sm font-semibold">
        {allBlocked
          ? sport
            ? `Every ${sport.label} game coming up is in a topic you blocked`
            : 'Every game coming up is in a topic you blocked'
          : sport
          ? `No ${sport.label} games in the next two weeks`
          : 'No games in the next two weeks'}
      </span>
      <span className="text-ink-500 text-xs">
        {allBlocked
          ? 'Unblock a topic from its page to see its games. Other markets are below.'
          : 'Game markets show up here automatically for connected leagues. Other markets are below.'}
      </span>
      {others.length > 0 && (
        <Row className="mt-1 flex-wrap gap-1.5 text-xs">
          {others.map((s) => (
            <Link
              key={s.key}
              href={sportPath(s.key)}
              className="border-ink-200 text-ink-600 hover:bg-canvas-50 rounded-full border px-2.5 py-1"
            >
              {s.emoji} {s.label}
              <span className="text-ink-400 ml-1 tabular-nums">
                {counts[s.key]}
              </span>
            </Link>
          ))}
        </Row>
      )}
    </Col>
  )
}
