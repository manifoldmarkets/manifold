import { keyBy } from 'lodash'
import { useRouter } from 'next/router'
import { useEffect, useMemo } from 'react'
import { OG_CARD_HEIGHT, OG_CARD_WIDTH } from 'common/edge/og'
import { withoutRaceMarkets } from 'common/race-weekends'
import { SportsOgMarket, sportsOgImageAlt } from 'common/sports-og'
import { CURATED_SPORTS } from 'common/sports-schedule'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { SportsPageTabs } from 'web/components/sports/sports-page-tabs'
import { sportsRedirect } from 'web/components/sports/sports-navigation'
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
import {
  EsportsSwitch,
  useShowEsports,
} from 'web/components/sports/esports-switch'
import {
  alsoHidesEsports,
  esportsTopicSlugs,
  isEsportsLeague,
  withoutEsports,
} from 'web/components/sports/esports-switch-state'
import { useSportTopicExtras } from 'web/components/sports/use-sport-topic'
import { useSportsIndex } from 'web/components/sports/use-sports-index'
import { useIsClient } from 'web/hooks/use-is-client'
import { useSaveReferral } from 'web/hooks/use-save-referral'
import { useSaveScroll } from 'web/hooks/use-save-scroll'
import { useSportsSchedule } from 'web/hooks/use-sports-schedule'
import { useUser } from 'web/hooks/use-user'
import { loadSportsOgMarket } from 'web/lib/sports-og'

export async function getStaticProps() {
  return {
    props: { ogMarket: await loadSportsOgMarket() },
    revalidate: 60,
  }
}

const ALL = { sport: 'all' } as const

export default function SportsPage({
  ogMarket,
}: {
  ogMarket: SportsOgMarket | null
}) {
  const user = useUser()
  useSaveReferral(user)
  useSaveScroll('sports', true)
  const router = useRouter()
  const isClient = useIsClient()

  // Sports were filters on this page (?sport=nfl, and ?tab=NFL before that),
  // and so were leagues (?league=nba): each opens its own page now, keeping
  // the rest of the query and the anchor (sportsRedirect).
  const redirect =
    isClient && router.isReady
      ? sportsRedirect(undefined, router.asPath)
      : undefined
  useEffect(() => {
    if (redirect) void router.replace(redirect)
  }, [redirect])

  const ready = router.isReady && !redirect
  const { schedule, rail, loading, refreshing, loadMore, hasMore } =
    useSportsSchedule('all', ready)
  const sports = rail?.sports ?? CURATED_SPORTS
  const sportsByKey = useMemo(() => keyBy(sports, 'key'), [sports])
  // The Follow / Block menu is in the toolbar under the header, beside
  // search and filters.
  const topic = useSportTopicExtras(
    ALL,
    isSportsBdlEnabled() ? 'toolbar' : 'button'
  )
  // Topics the visitor blocked stay out of the feed.
  const hidesBlocked = useBlockedTopicFilter(
    ownTopicSlugs('all', undefined, undefined)
  )
  // So does esports, once the visitor hides it: its matches, results, leagues
  // and markets leave this page (the Esports page keeps them all).
  const [showEsports, setShowEsports, esportsRead] = useShowEsports()
  const esportsOff = isSportsBdlEnabled() && !showEsports
  const esportsSlugs = esportsTopicSlugs(useSportsIndex().index)
  const hides = useMemo(
    () =>
      esportsOff ? alsoHidesEsports(hidesBlocked, esportsSlugs) : hidesBlocked,
    [esportsOff, hidesBlocked, esportsSlugs.join()]
  )
  const listed = useMemo(
    () => ({
      games: esportsOff
        ? withoutEsports(schedule?.games ?? [])
        : schedule?.games,
      results: esportsOff
        ? withoutEsports(schedule?.results ?? [])
        : schedule?.results,
      upcoming: esportsOff
        ? withoutEsports(schedule?.upcoming ?? [])
        : schedule?.upcoming ?? [],
    }),
    [esportsOff, schedule?.games, schedule?.results, schedule?.upcoming]
  )
  // The choice has two controls, always in step: the button at the end of the
  // league row and a group in Filters. Both are there once the saved choice
  // is read. They don't go by what's loaded: an esports market can be in
  // Futures with no match on, and with the schedule not loaded at all.
  const esportsControls = isSportsBdlEnabled() && esportsRead
  const esportsSwitch = esportsControls ? (
    <EsportsSwitch
      on={showEsports}
      setOn={(on) => setShowEsports(on, 'button')}
    />
  ) : undefined
  // F1 sessions go in the feed among the games, each on its own day.
  const { games, weekends } = useUnblockedSchedule(
    listed.games,
    schedule?.raceWeekends,
    hides,
    sportsByKey
  )
  const lookingPastBlocked = useLoadPastBlocked({
    feed: 'all',
    shown: shownCount(games, weekends),
    loaded: schedule?.games.length ?? 0,
    hasMore,
    loadMore,
    // The switch can change what's shown while a refresh is under way.
    busy: refreshing,
  })
  // For the empty feed to say why: whether anything is on at all, and whether
  // showing esports alone would bring some of it back (not if the visitor
  // blocked esports as well).
  const on = shownCount(schedule?.games ?? [], schedule?.raceWeekends ?? [])
  const withEsports = useUnblockedSchedule(
    schedule?.games,
    schedule?.raceWeekends,
    hidesBlocked,
    sportsByKey
  )
  const onlyEsportsLeft =
    esportsOff && shownCount(withEsports.games, withEsports.weekends) > 0
  const markets = {
    sport: 'all' as const,
    upcoming: withoutRaceMarkets(listed.upcoming, weekends),
    sportsByKey,
    enabled: ready,
  }

  // On its way to another page: nothing to show or count as a view here.
  if (redirect) return null

  return (
    <SportsShell
      selected="all"
      rail={rail}
      heading="Sports"
      leagues={
        isSportsBdlEnabled() ? schedule?.availableLeagues ?? [] : undefined
      }
      hideLeague={esportsOff ? isEsportsLeague : undefined}
      upcoming={schedule?.upcoming}
      actions={isSportsBdlEnabled() ? esportsSwitch : topic.follow}
      notice={topic.notice}
      hides={hides}
      seo={{
        title: 'Sports',
        description:
          'Bet on every game: live odds and upcoming games across the NFL, NBA, MLB, soccer and more.',
        url: '/sports',
        // Encode the server snapshot so the image and its alt text agree, even
        // if a crawler requests the image after the featured game changes.
        ogProps: {
          endpoint: 'sports',
          props: ogMarket ? { market: JSON.stringify(ogMarket) } : {},
        },
        imageSize: { width: OG_CARD_WIDTH * 2, height: OG_CARD_HEIGHT * 2 },
        imageAlt: sportsOgImageAlt(ogMarket),
      }}
      trackPageView="/sports"
    >
      <SportsPageTabs
        sportKey="all"
        trackingName="sports tabs"
        topicTabs={topic.tabs}
        follow={topic.follow}
        markets={markets}
        results={listed.results}
        feed={{
          games,
          raceWeekends: weekends,
          loading: loading || !schedule || lookingPastBlocked,
          hasMore,
          loadMore,
          showLeague: true,
          esports: esportsControls
            ? {
                on: showEsports,
                setOn: (on) => setShowEsports(on, 'filters'),
              }
            : undefined,
          empty: (
            <div className="flex flex-col gap-6">
              <NoGames
                sports={sports}
                counts={rail?.counts ?? {}}
                communityMarkets={markets.upcoming.length > 0}
                allBlocked={on > 0}
                showEsports={
                  onlyEsportsLeft
                    ? () => setShowEsports(true, 'empty')
                    : undefined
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
