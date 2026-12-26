import { keyBy, uniq } from 'lodash'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect, useMemo, useState } from 'react'
import { withoutRaceMarkets } from 'common/race-weekends'
import {
  SportInfo,
  sportFromSlug,
  SportsIndex,
  sportsPathForTopic,
  SportsSubtopic,
} from 'common/sports-schedule'
import { Col } from 'web/components/layout/col'
import { QueryUncontrolledTabs } from 'web/components/layout/tabs'
import { GameFeed } from 'web/components/sports/schedule-list'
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

type TopicSeo = { title: string; description: string; url: string }

const first = (v: string | string[] | undefined) =>
  Array.isArray(v) ? v[0] : v

// Slugs can hold capitals (a clash gets a random suffix), so the exact slug
// first, then any case.
const findBySlug = <T extends { slug?: string }>(
  list: readonly T[] | undefined,
  slug: string | undefined
) =>
  slug === undefined
    ? undefined
    : list?.find((t) => t.slug === slug) ??
      list?.find((t) => t.slug?.toLowerCase() === slug.toLowerCase())

// The path as the slugs read: an encoded one never matches the slug it is.
const decodedPath = (path: string) => {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

const topicSeo = (
  topic: Pick<SportsSubtopic, 'id' | 'slug' | 'label'>,
  index: Pick<SportsIndex, 'sports' | 'topics'>
): TopicSeo => ({
  title: topic.label,
  description: `${topic.label} odds on Manifold`,
  url: sportsPathForTopic(topic, index) ?? '/sports',
})

// The page's title and canonical URL in its server HTML, for crawlers and
// link previews. Null when the sports list is unavailable or has no such
// topic; the page works it out once it loads.
export async function getStaticProps(ctx: {
  params: { sport: string; topic: string }
}) {
  let seo: TopicSeo | null = null
  try {
    const index = await api('sports-index', {})
    const topics = index.topics ?? []
    const topic = findBySlug(topics, ctx.params.topic)
    // A sport's main topic opens the sport's page (/sports/all/nba).
    const mainOf = topic
      ? undefined
      : findBySlug(index.sports, ctx.params.topic)
    if (topic) seo = topicSeo(topic, { sports: index.sports, topics })
    else if (mainOf?.slug)
      seo = {
        ...topicSeo(
          { id: '', slug: mainOf.slug, label: mainOf.longLabel },
          { sports: index.sports, topics }
        ),
        title: `${mainOf.longLabel} games and markets`,
      }
  } catch (e) {
    console.error('Could not load the sports index', e)
  }
  return { props: { seo }, revalidate: seo ? 12 * 3600 : 600 }
}

export async function getStaticPaths() {
  return { paths: [], fallback: 'blocking' }
}

/**
 * A topic under Sports that isn't a sport (a league, a season, a side topic,
 * or a topic that groups sports), under its sport: its games, its markets and
 * its leaderboards. /topic/<slug> opens this page for every such topic.
 */
export default function SportTopicPage(props: { seo: TopicSeo | null }) {
  const user = useUser()
  useSaveReferral(user)
  const router = useRouter()
  const isClient = useIsClient()
  const rawSport = first(router.query.sport)
  const rawTopic = first(router.query.topic)
  useSaveScroll(`sports-${rawSport ?? ''}-${rawTopic ?? ''}`, true)

  const index = useSportsIndex()
  const topic = findBySlug(index.index?.topics, rawTopic)
  // A sport's main topic has the sport's page.
  const mainOf = topic ? undefined : findBySlug(index.index?.sports, rawTopic)
  // The index is kept for the session, so a topic filed under Sports since
  // it loaded isn't in it: ask again once before saying there's no such topic.
  const missing = !!index.index && !!rawTopic && !topic && !mainOf
  const [recheckedFor, setRecheckedFor] = useState<string>()
  const rechecked = recheckedFor === rawTopic
  useEffect(() => {
    if (missing && !rechecked) {
      setRecheckedFor(rawTopic)
      index.refresh()
    }
  }, [missing, rechecked])
  // One URL per topic: under the sport it's filed under, or its sport's or
  // family's page (sportsPathForTopic). The query (the tab, a referrer) and
  // the anchor carry over.
  const redirect = useMemo(() => {
    if (!isClient || !router.isReady || !index.index) return undefined
    const path =
      topic || mainOf
        ? sportsPathForTopic(
            topic ?? { id: '', slug: mainOf?.slug ?? '' },
            index.index
          )
        : undefined
    const hashAt = router.asPath.indexOf('#')
    const rest = hashAt < 0 ? router.asPath : router.asPath.slice(0, hashAt)
    const queryAt = rest.indexOf('?')
    const current = queryAt < 0 ? rest : rest.slice(0, queryAt)
    return path && path !== decodedPath(current)
      ? path + rest.slice(current.length) + router.asPath.slice(rest.length)
      : undefined
  }, [isClient, router.isReady, router.asPath, index.index, topic, mainOf])
  useEffect(() => {
    if (redirect) void router.replace(redirect)
  }, [redirect])

  const ready = router.isReady && !!topic && !redirect
  const { schedule, rail, loading, refreshing, loadMore, hasMore } =
    useSportsSchedule(topic?.sport ?? 'all', ready, topic?.id)
  const sportsByKey = useMemo(
    () => keyBy(index.index?.sports ?? [], 'key'),
    [index.index?.sports]
  )
  const sport: SportInfo | 'all' | undefined = topic
    ? topic.sport === 'all'
      ? 'all'
      : index.index?.sports.find((s) => s.key === topic.sport)
    : undefined
  const scope = useMemo(
    () => (sport && topic ? { sport, topic } : undefined),
    [sport, topic]
  )
  const extras = useSportTopicExtras(scope)
  // Topics the visitor blocked stay out of the feed, unless it's this one or
  // one above it.
  const hides = useBlockedTopicFilter(
    ownTopicSlugs(sport, topic, index.index?.topics)
  )
  // F1 weekends with a market in the topic: each session goes among the games.
  const { games, weekends } = useUnblockedSchedule(
    schedule?.games,
    schedule?.raceWeekends,
    hides,
    sportsByKey
  )
  const { looking: lookingPastBlocked, retry } = useLoadPastBlocked({
    feed: `${topic?.sport ?? ''}/${topic?.id ?? ''}`,
    shown: shownCount(games, weekends),
    loaded: schedule?.games.length ?? 0,
    hasMore,
    loadMore,
    busy: refreshing,
  })
  const unknown =
    (missing && rechecked && !index.loading) || (index.failed && !topic)

  // On its way to its URL: nothing to show or count as a view here.
  if (redirect) return null

  if (unknown || (topic && !sport)) {
    return (
      <SportsShell
        selected="all"
        rail={rail}
        heading="Topic not found"
        seo={{ title: 'Sports', description: '', url: '/sports' }}
        trackPageView="/sports/unknown-topic"
      >
        <Col className="border-ink-200 bg-canvas-0 mt-3 gap-1.5 rounded-lg border px-4 py-4">
          <span className="text-ink-900 text-sm font-semibold">
            {index.failed
              ? "Couldn't load the sports topics."
              : `We don't have a sports topic called "${rawTopic}".`}
          </span>
          <Link href="/sports" className="text-primary-700 text-sm">
            See every game →
          </Link>
        </Col>
      </SportsShell>
    )
  }

  const hasGames = schedule
    ? shownCount(games, weekends) > 0 || lookingPastBlocked || !!retry
    : undefined
  const showLeague = uniq(games.map((g) => g.league)).length > 1
  const info = topic && topicInfo(topic, sport)
  const markets = info && (
    <SportMarkets
      sport={info}
      upcoming={withoutRaceMarkets(schedule?.upcoming ?? [], weekends)}
      sportsByKey={sportsByKey}
      enabled={ready}
    />
  )

  return (
    <SportsShell
      // While the topic loads, the sport its URL names.
      selected={
        topic?.sport ??
        (rawSport ? sportFromSlug(rawSport.toLowerCase()) : 'all')
      }
      rail={rail}
      upcoming={schedule?.upcoming}
      actions={extras.follow}
      notice={extras.notice}
      heading={
        topic ? (
          <>
            {topic.emoji && <span className="mr-2">{topic.emoji}</span>}
            {topic.label}
          </>
        ) : (
          <span className="bg-ink-100 inline-block h-7 w-40 animate-pulse rounded align-middle" />
        )
      }
      hides={hides}
      seo={
        topic && index.index
          ? topicSeo(topic, index.index)
          : props.seo ?? { title: 'Sports', description: '' }
      }
      trackPageView={`/sports/${rawSport ?? ''}/${rawTopic ?? ''}`}
    >
      {topic && (
        <QueryUncontrolledTabs
          trackingName="sport topic tabs"
          tabs={[
            // Once it's clear a topic has no games (a side topic, a league
            // out of season), its page starts at its markets.
            ...(hasGames === false
              ? []
              : [
                  {
                    title: 'Games',
                    queryString: 'games',
                    content: (
                      <div className="pt-3">
                        <GameFeed
                          key={topic.id}
                          games={games}
                          raceWeekends={weekends}
                          loading={loading || !schedule || lookingPastBlocked}
                          hasMore={hasMore}
                          loadMore={loadMore}
                          refreshing={refreshing}
                          showLeague={showLeague}
                          empty={
                            retry ? (
                              <Col className="gap-6">
                                <NoGames
                                  sport={info}
                                  sports={[]}
                                  counts={{}}
                                  retry={retry}
                                />
                                {markets}
                              </Col>
                            ) : (
                              markets
                            )
                          }
                        />
                      </div>
                    ),
                  },
                ]),
            {
              title: 'Markets',
              queryString: 'markets',
              content: <div className="pt-3">{markets}</div>,
            },
            ...extras.tabs,
          ]}
        />
      )}
    </SportsShell>
  )
}

// The page's markets search the topic and every topic under it, and a market
// made from it gets the topic.
function topicInfo(
  topic: SportsSubtopic,
  sport: SportInfo | 'all' | undefined
): SportInfo {
  return {
    key: `topic-${topic.id}`,
    label: topic.label,
    longLabel: topic.label,
    emoji: topic.emoji ?? (sport && sport !== 'all' ? sport.emoji : '🏟️'),
    groupIds: topic.groupIds,
    slug: topic.slug,
  }
}
