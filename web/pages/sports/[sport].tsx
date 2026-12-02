import { keyBy, uniq } from 'lodash'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect, useMemo } from 'react'
import { withoutRaceMarkets } from 'common/race-weekends'
import {
  CURATED_SPORTS,
  SPORT_KEY_RE,
  sportFromSlug,
  sportPath,
  sportSlug,
} from 'common/sports-schedule'
import { Col } from 'web/components/layout/col'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { sportsFamilies } from 'common/sports-navigation-family'
import { SportsPageTabs } from 'web/components/sports/sports-page-tabs'
import {
  sportsLeague,
  sportsView,
  sportsViewHref,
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
import { useSaveReferral } from 'web/hooks/use-save-referral'
import { useSaveScroll } from 'web/hooks/use-save-scroll'
import { useSportsSchedule } from 'web/hooks/use-sports-schedule'
import { useUser } from 'web/hooks/use-user'

/**
 * One sport: its games match by match, each with the markets on it, and a
 * tab for everything else (futures, trending, this week's other markets).
 */
export default function SportPage() {
  const user = useUser()
  useSaveReferral(user)
  const router = useRouter()
  const raw = Array.isArray(router.query.sport)
    ? router.query.sport[0]
    : router.query.sport
  const slug =
    raw && SPORT_KEY_RE.test(raw.toLowerCase()) ? raw.toLowerCase() : undefined
  // /sports/motorsport is the 'racing' family, which only exists with the
  // new navigation: without it, F1's own page.
  const family = slug && sportFromSlug(slug)
  const key = family === 'racing' && !isSportsBdlEnabled() ? 'f1' : family
  useSaveScroll(`sports-${key ?? ''}`, true)
  // One URL per sport, and All is /sports. /sports/racing moves to
  // /sports/motorsport.
  useEffect(() => {
    if (!key || (key !== 'all' && raw === sportSlug(key))) return
    const bdl = isSportsBdlEnabled()
    const target = new URL(
      bdl
        ? sportsViewHref(key, sportsView(router.query.tab), router.query.league)
        : sportPath(key),
      'http://localhost'
    )
    // Keep the rest of the query (a referrer, campaign tags) and the anchor,
    // read from the URL itself: router.query also holds the route's `sport`.
    const hashAt = router.asPath.indexOf('#')
    const path = hashAt < 0 ? router.asPath : router.asPath.slice(0, hashAt)
    const hash = hashAt < 0 ? '' : router.asPath.slice(hashAt)
    const current = new URL(path, 'http://localhost').searchParams
    current.forEach((value, name) => {
      // On /sports a `sport` param is the legacy sport picker: /sports/all
      // has already said which.
      if (key === 'all' && name === 'sport') return
      if (!bdl || (name !== 'tab' && name !== 'league'))
        target.searchParams.append(name, value)
    })
    void router.replace(target.pathname + target.search + hash)
  }, [raw, key])

  const ready = router.isReady && !!key && key !== 'all'
  const selectedLeague = isSportsBdlEnabled()
    ? sportsLeague(router.query.league)
    : undefined
  const { schedule, rail, loading, loadMore, hasMore } = useSportsSchedule(
    key ?? 'all',
    ready,
    undefined,
    selectedLeague ?? undefined
  )
  const sports = rail?.sports ?? CURATED_SPORTS
  const sportsByKey = useMemo(() => keyBy(sports, 'key'), [sports])
  const families = useMemo(
    () => (isSportsBdlEnabled() ? keyBy(sportsFamilies(sports), 'key') : {}),
    [sports]
  )
  const sport = key ? families[key] ?? sportsByKey[key] : undefined
  const scope = useMemo(() => sport && { sport }, [sport])
  const topic = useSportTopicExtras(scope)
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
  const lookingPastBlocked = useLoadPastBlocked({
    feed: key ?? '',
    shown: shownCount(games, weekends),
    loaded: schedule?.games.length ?? 0,
    hasMore,
    loadMore,
  })
  // Only judge once this sport's own response is in.
  const unknown =
    router.isReady && key !== 'all' && (!key || (!!schedule && !sport))

  // Tag cards with their league only when the sport has several (soccer).
  const showLeague = uniq(games.map((g) => g.league)).length > 1
  // F1's weekends (the API sends them only for F1): each session in the feed,
  // the next one featured, and the title fight under it.
  const isF1 = key === 'f1' || (isSportsBdlEnabled() && key === 'racing')
  const championships = schedule?.raceChampionships ?? []
  const titleFight = championships.length > 0 && (
    <RaceChampionships championships={championships} />
  )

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
      hides={hides}
      seo={{
        title: sport ? `${sport.longLabel} games and markets` : 'Sports',
        description: sport
          ? `Live odds on every ${sport.label} game, plus props, futures and side-bets.`
          : '',
        url: key ? sportPath(key) : '/sports',
      }}
      trackPageView={key ? sportPath(key) : '/sports/'}
    >
      <SportsPageTabs
        sportKey={key ?? ''}
        trackingName="sport tabs"
        topicTabs={topic.tabs}
        markets={markets}
        results={schedule?.results}
        feed={{
          games,
          raceWeekends: weekends,
          loading: loading || !schedule || lookingPastBlocked,
          hasMore,
          loadMore,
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
                allBlocked={
                  shownCount(
                    schedule?.games ?? [],
                    schedule?.raceWeekends ?? []
                  ) > 0
                }
              />
              <SportMarkets {...markets} />
            </div>
          ),
        }}
      />
    </SportsShell>
  )
}
