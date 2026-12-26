import { keyBy, uniq } from 'lodash'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect, useMemo } from 'react'
import { BDL_LEAGUES, BdlLeagueKey } from 'common/bdl/leagues'
import { withoutRaceMarkets } from 'common/race-weekends'
import {
  leagueHref,
  CURATED_SPORTS,
  SPORT_CATEGORIES,
  SportInfo,
  sportForSegment,
  sportPath,
} from 'common/sports-schedule'
import { Col } from 'web/components/layout/col'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import {
  sportsFamilies,
  sportsFamilyLabel,
  sportsPageKey,
} from 'common/sports-navigation-family'
import { SportsPageTabs } from 'web/components/sports/sports-page-tabs'
import {
  sportsLeague,
  sportsRedirect,
} from 'web/components/sports/sports-navigation'
import { RaceChampionships } from 'web/components/sports/race-championships'
import {
  NoGames,
  SportMarkets,
  SportsShell,
} from 'web/components/sports/sports-shell'
import {
  ownTopicSlugs,
  shownCount,
  useBlockedTopicFilter,
  useLoadPastBlocked,
  useUnblockedSchedule,
} from 'web/components/sports/blocked-topics'
import { useSportsIndex } from 'web/components/sports/use-sports-index'
import { useSportTopicExtras } from 'web/components/sports/use-sport-topic'
import { useIsClient } from 'web/hooks/use-is-client'
import { useSaveReferral } from 'web/hooks/use-save-referral'
import { useSaveScroll } from 'web/hooks/use-save-scroll'
import { useSportsSchedule } from 'web/hooks/use-sports-schedule'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'

type SportSeo = { title: string; description: string; url: string }

const sportSeo = (
  page: string,
  sport: Pick<SportInfo, 'label' | 'longLabel'>,
  // A league picked on the family's page is a page of its own.
  league?: BdlLeagueKey
): SportSeo => {
  const name = league ? BDL_LEAGUES[league].shortLabel : sport.label
  return {
    title: `${
      league ? BDL_LEAGUES[league].label : sport.longLabel
    } games and markets`,
    description: `Live odds on every ${name} game, plus props, futures and side-bets.`,
    url: league ? leagueHref(league) : sportPath(page),
  }
}

// The page's title and canonical URL in its server HTML, for crawlers and
// link previews: the sport its URL opens, by name. Null when that takes the
// sports list and it's unavailable, or no sport has that key; the page works
// it out once it loads. A segment no sport key could be is a 404.
export async function getStaticProps(ctx: { params: { sport: string } }) {
  const key = sportForSegment(ctx.params.sport)
  if (!key) return { notFound: true, revalidate: 12 * 3600 }
  const page = sportsPageKey(key)
  let seo: SportSeo | null = null
  if (page !== 'all') {
    const family = isSportsBdlEnabled() ? sportsFamilyLabel(page) : undefined
    const curated = SPORT_CATEGORIES.find((c) => c.key === page)
    if (family) seo = sportSeo(page, { label: family, longLabel: family })
    else if (curated) seo = sportSeo(page, curated)
    else {
      try {
        const { sports } = await api('sports-index', {})
        const sport = sports.find((s) => s.key === page)
        if (sport) seo = sportSeo(page, sport)
      } catch (e) {
        console.error('Could not load the sports index', e)
      }
    }
  }
  return { props: { seo }, revalidate: seo ? 12 * 3600 : 600 }
}

export async function getStaticPaths() {
  return { paths: [], fallback: 'blocking' }
}

const first = (v: string | string[] | undefined) =>
  Array.isArray(v) ? v[0] : v

/**
 * One sport: its games match by match, each with the markets on it, and a
 * tab for everything else (futures, trending, this week's other markets).
 */
export default function SportPage(props: { seo: SportSeo | null }) {
  const user = useUser()
  useSaveReferral(user)
  const router = useRouter()
  const isClient = useIsClient()
  const raw = first(router.query.sport)
  // /sports/motorsport is the 'racing' family, which only exists with the
  // new navigation: without it, F1's own page (sportForSegment).
  const key = raw === undefined ? undefined : sportForSegment(raw)
  useSaveScroll(`sports-${key ?? ''}`, true)
  // One URL per page and per league (sportsRedirect), keeping the rest of
  // the query and the anchor. Worked out in the browser, which has them.
  const redirect =
    isClient && router.isReady && raw !== undefined
      ? sportsRedirect(raw, router.asPath)
      : undefined
  useEffect(() => {
    if (redirect) void router.replace(redirect)
  }, [redirect])

  const ready = router.isReady && !!key && key !== 'all' && !redirect
  // Anything but a league's key is redirected first.
  const selectedLeague = isSportsBdlEnabled()
    ? sportsLeague(router.query.league)
    : undefined
  const { schedule, rail, loading, refreshing, loadMore, hasMore } =
    useSportsSchedule(
      key ?? 'all',
      ready,
      undefined,
      selectedLeague ?? undefined
    )
  const sports = rail?.sports ?? CURATED_SPORTS
  const sportsByKey = useMemo(() => keyBy(sports, 'key'), [sports])
  // Maps, so a URL like /sports/constructor finds no sport rather than an
  // Object method.
  const sport = useMemo(() => {
    if (!key) return undefined
    const families = isSportsBdlEnabled() ? sportsFamilies(sports) : []
    return (
      families.find((s) => s.key === key) ??
      new Map(sports.map((s) => [s.key, s])).get(key)
    )
  }, [sports, key])
  const scope = useMemo(() => sport && { sport }, [sport])
  // The Follow / Block menu is in the toolbar under the header, beside
  // search and filters.
  const topic = useSportTopicExtras(
    scope,
    isSportsBdlEnabled() ? 'toolbar' : 'button'
  )
  const { index } = useSportsIndex()
  // Topics the visitor blocked stay out of the feed, unless it's this sport's.
  const hides = useBlockedTopicFilter(
    ownTopicSlugs(sport, undefined, index?.topics)
  )
  const { games, weekends } = useUnblockedSchedule(
    schedule?.games,
    schedule?.raceWeekends,
    hides,
    sportsByKey
  )
  const { looking: lookingPastBlocked, retry } = useLoadPastBlocked({
    feed: key ?? '',
    shown: shownCount(games, weekends),
    loaded: schedule?.games.length ?? 0,
    hasMore,
    loadMore,
    busy: refreshing,
  })
  // Only judge once this sport's own response is in.
  // In the browser only: the server HTML can't know (its router isn't ready).
  const unknown =
    isClient &&
    router.isReady &&
    key !== 'all' &&
    (!key || (!!schedule && !sport))

  // On its way to its URL (or to /sports, for /sports/all): nothing to show
  // or count as a view here.
  if (redirect || key === 'all') return null

  if (unknown) {
    return (
      <SportsShell
        selected="all"
        rail={rail}
        heading="Sport not found"
        seo={{ title: 'Sports', description: '', url: '/sports' }}
        trackPageView="/sports/unknown"
      >
        <Col className="border-ink-200 bg-canvas-0 mt-3 gap-1.5 rounded-lg border px-4 py-4">
          <span className="text-ink-900 text-sm font-semibold">
            We don't have a sport called "{raw}".
          </span>
          <Link href="/sports" className="text-primary-700 text-sm">
            See every game →
          </Link>
        </Col>
      </SportsShell>
    )
  }

  // Tag cards with their league only when the sport has several (soccer).
  const showLeague = uniq(games.map((g) => g.league)).length > 1
  // F1's weekends (the API sends them only for F1): each session in the feed,
  // the next one featured, and the title fight under it.
  const isF1 = key === 'f1' || (isSportsBdlEnabled() && key === 'racing')
  const championships = schedule?.raceChampionships ?? []
  const titleFight = championships.length > 0 && (
    <RaceChampionships championships={championships} />
  )

  const markets = {
    sport: sport ?? ('all' as const),
    upcoming: withoutRaceMarkets(schedule?.upcoming ?? [], weekends),
    sportsByKey,
    enabled: ready && !!sport,
  }
  return (
    <SportsShell
      selected={key ?? 'all'}
      rail={rail}
      heading={
        sport ? (
          <>
            <span className="mr-2">{sport.emoji}</span>
            {/* The rail's short label fits beside the back arrow on phones. */}
            <span className="sm:hidden">{sport.label}</span>
            <span className="hidden sm:inline">{sport.longLabel}</span>
          </>
        ) : (
          <span className="bg-ink-100 inline-block h-7 w-40 animate-pulse rounded align-middle" />
        )
      }
      leagues={
        isSportsBdlEnabled() ? schedule?.availableLeagues ?? [] : undefined
      }
      upcoming={schedule?.upcoming}
      actions={isSportsBdlEnabled() ? undefined : topic.follow}
      notice={topic.notice}
      hides={hides}
      seo={
        sport && key
          ? sportSeo(key, sport, selectedLeague ?? undefined)
          : props.seo ?? { title: 'Sports', description: '' }
      }
      trackPageView={key ? sportPath(key) : '/sports/'}
    >
      <SportsPageTabs
        // Search, filters and the day picked are this sport's alone.
        key={key}
        sportKey={key ?? ''}
        trackingName="sport tabs"
        topicTabs={topic.tabs}
        follow={topic.follow}
        markets={markets}
        results={schedule?.results}
        feed={{
          games,
          raceWeekends: weekends,
          loading: loading || !schedule || lookingPastBlocked,
          hasMore,
          loadMore,
          refreshing,
          showLeague,
          featureNext: isF1,
          fullRaceHero: isF1,
          belowFeatured: titleFight,
          empty: (
            <div className="flex flex-col gap-6">
              {titleFight}
              <NoGames
                sport={sport}
                sports={sports}
                counts={rail?.counts ?? {}}
                communityMarkets={markets.upcoming.length > 0}
                allBlocked={
                  shownCount(
                    schedule?.games ?? [],
                    schedule?.raceWeekends ?? []
                  ) > 0
                }
                retry={retry}
              />
              <SportMarkets {...markets} />
            </div>
          ),
        }}
      />
    </SportsShell>
  )
}
