import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { BdlLeagueKey } from 'common/bdl/leagues'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { useEvent } from 'client-common/hooks/use-event'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { SPORTS_SCHEDULE_PAGE_SIZE as SCHEDULE_PAGE_SIZE } from 'common/sports-game-feed'
import { AnySportKey, SportsScheduleResponse } from 'common/sports-schedule'
import {
  adoptedGames,
  appendPage,
  pruneLiveForPage,
  refreshLoadedFeed,
  ScheduleFeed,
} from 'common/sports-schedule-feed'
import {
  applySportsLive,
  decodeSportsScoreTick,
  newerSportsScoreTick,
  LiveGameState,
} from 'common/sports-schedule-live'
import { HOUR_MS } from 'common/util/time'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { api } from 'web/lib/api/api'

/** The endpoint's largest `limit`: a refresh re-reads at most this many. */
const MAX_SCHEDULE_LIMIT = 400
/** Refetch cadence while something is live or about to start… */
const ACTIVE_REFRESH_MS = 2 * 60_000
/** …and while nothing is: still needed to pick up kickoffs, closes and new markets. */
const IDLE_REFRESH_MS = 5 * 60_000

/**
 * What the sport and league rails show: the same in every response, whatever
 * the sport.
 */
export type SportsRailData = Pick<
  SportsScheduleResponse,
  'sports' | 'counts' | 'liveCount' | 'railLeagues'
>

/**
 * The sports schedule for a sport (or every sport), kept live:
 *  - answer probabilities move over the per-contract `updated-answers` topic
 *  - in-play scores arrive over `sports-live` (only for games near kickoff)
 *  - a periodic refetch catches state transitions (kickoff, resolution, new
 *    markets); faster while anything is live or about to start.
 *
 * Rows stay pure: this hook owns the single set of subscriptions for the
 * whole list, so a 100-game page costs ~100 topics, not 300+.
 */
export function useSportsSchedule(
  sport: AnySportKey | 'all',
  enabled = true,
  /** A topic under Sports (SportsSubtopic.id): only its games and markets. */
  topic?: string,
  league?: BdlLeagueKey
) {
  // Everything loaded for this sport or topic (see ScheduleFeed), kept in
  // memory per page so switching back is instant. Tagged with what it's for:
  // the sport page stays mounted when the URL moves to another sport, and the
  // stored value for the new one only arrives after a render.
  const scope = topic ? `${sport}/${topic}` : sport
  const view = league ? `${scope}?league=${encodeURIComponent(league)}` : scope
  const [stored, setStored] = usePersistentInMemoryState<
    (ScheduleFeed & { sport: string }) | undefined
  >(undefined, `sports-feed-${view}`)
  const feed = stored?.sport === view ? stored : undefined
  const feedRef = useRef(feed)
  feedRef.current = feed
  const [loading, setLoading] = useState(false)
  // Plain state (not the persistent store): ticks arrive every few seconds
  // during live games and the overlay is cheap to rebuild from a refetch.
  const [live, setLive] = useState<Record<string, LiveGameState>>({})

  // Every refresh starts a new generation. A response from an older one (an
  // earlier refresh, another sport, a page loaded before the refresh) is
  // dropped rather than mixed in.
  const generation = useRef(0)

  const refreshing = useRef(false)
  const refresh = useEvent(async () => {
    if (!enabled) return
    const gen = ++generation.current
    refreshing.current = true
    setLoading(true)
    try {
      const result = await refreshLoadedFeed(
        feedRef.current,
        SCHEDULE_PAGE_SIZE,
        MAX_SCHEDULE_LIMIT,
        (limit, cursor) =>
          api('sports-schedule', { sport, topic, limit, cursor, league }),
        () => gen === generation.current,
        isSportsBdlEnabled()
      )
      if (!result || gen !== generation.current) return
      setLive((prev) => result.pages.reduce(pruneLiveForPage, prev))
      setStored({ ...result.feed, sport: view })
    } catch (e) {
      console.error('Failed to load the sports schedule', e)
    } finally {
      if (gen === generation.current) {
        refreshing.current = false
        setLoading(false)
      }
    }
  })

  useEffect(() => {
    if (enabled) refresh()
    return () => {
      generation.current++
      refreshing.current = false
    }
  }, [view, enabled])

  // The next-page read under way, and the generation it's for. Everyone who
  // asks in that generation shares it, so a scroll marker that remounts gets
  // the read's real answer. A read from before a refresh is dropped when it
  // lands (below), so it doesn't hold up the next.
  type PageRead = { gen: number; read?: Promise<boolean> }
  const loadingMore = useRef<PageRead | undefined>(undefined)
  const loadMore = useEvent((): Promise<boolean> => {
    const current = feedRef.current
    const cursor = current?.cursor
    const gen = generation.current
    if (!current || !cursor) return Promise.resolve(false)
    const pending = loadingMore.current
    if (pending?.gen === gen && pending.read) return pending.read
    // A refresh is re-reading the feed and its cursor. There's more, but not
    // until it's done: the caller asks again (the scroll marker on its timer;
    // useLoadPastBlocked when the refresh ends).
    if (isSportsBdlEnabled() && refreshing.current) return Promise.resolve(true)
    const mine: PageRead = { gen }
    loadingMore.current = mine
    mine.read = (async () => {
      try {
        const page = await api('sports-schedule', {
          sport,
          topic,
          league,
          limit: SCHEDULE_PAGE_SIZE,
          cursor,
        })
        const latest = feedRef.current
        const next =
          gen === generation.current && latest
            ? appendPage(latest, cursor, page)
            : undefined
        // A refresh replaced the pages meanwhile: say there's more, so the
        // feed asks again from the refreshed cursor.
        if (!next || !latest) return !!feedRef.current?.cursor
        // Only the games the feed took from the page: see pruneLiveForPage.
        const adopted = adoptedGames(latest, page)
        setLive((prev) => pruneLiveForPage(prev, adopted))
        setStored({ ...next, sport: view })
        return !!next.cursor
      } catch (e) {
        console.error('Failed to load more sports games', e)
        // A read a refresh has overtaken says nothing about the feed now: as
        // above, there's more if the refreshed feed has a cursor.
        return gen === generation.current ? false : !!feedRef.current?.cursor
      } finally {
        if (loadingMore.current === mine) loadingMore.current = undefined
      }
    })()
    return mine.read
  })

  // The rail's sports, counts and live count cover every sport, whichever one
  // was asked for. Keep the latest across sport switches: a sport that hasn't
  // loaded yet would otherwise empty the rail, drop every count and reshuffle
  // the chips until its response arrives.
  const [lastRail, setLastRail] = usePersistentInMemoryState<
    SportsRailData | undefined
  >(undefined, 'sports-schedule-rail')
  const response = feed?.response
  useEffect(() => {
    if (!response) return
    setLastRail({
      sports: response.sports,
      counts: response.counts,
      liveCount: response.liveCount,
      railLeagues: response.railLeagues,
    })
  }, [response])
  const rail: SportsRailData | undefined = response
    ? {
        sports: response.sports,
        counts: response.counts,
        liveCount: response.liveCount,
        railLeagues: response.railLeagues,
      }
    : lastRail

  const games = feed?.games ?? []
  const isPageVisible = useIsPageVisible()
  const now = Date.now()

  const topics = useMemo(() => {
    const out: string[] = []
    for (const g of games) {
      if (g.status === 'finished') continue
      out.push(`contract/${g.id}/updated-answers`)
      // The poller only broadcasts around kickoff, so the topic is idle until
      // then; subscribing early means the first in-play tick flips the row to
      // live without waiting for a refetch. Community games have no feed.
      if (g.kickoffKnown || (isSportsBdlEnabled() && g.sportsLeagueKey))
        out.push(`contract/${g.id}/sports-live`)
    }
    return out
  }, [
    games
      .map(
        (g) =>
          `${g.id}:${g.status}:${g.kickoffKnown}:${g.sportsLeagueKey ?? ''}`
      )
      .join(','),
  ])

  useApiSubscription({
    topics,
    enabled: topics.length > 0 && isPageVisible,
    onBroadcast: ({ topic, data }) => {
      const id = topic.split('/')[1]
      if (!id) return
      const at = data.broadcastTime as number | undefined
      if (topic.endsWith('/updated-answers')) {
        const updates = (data.answers ?? []) as { id: string; prob?: number }[]
        if (at == null || !Number.isFinite(at)) return
        setLive((prev) => {
          const probs = { ...(prev[id]?.probs ?? {}) }
          for (const a of updates) {
            if (
              a.prob != null &&
              Number.isFinite(a.prob) &&
              at >= (probs[a.id]?.at ?? 0)
            )
              probs[a.id] = { value: a.prob, at }
          }
          return { ...prev, [id]: { ...prev[id], probs } }
        })
      } else if (topic.endsWith('/sports-live')) {
        const tick = decodeSportsScoreTick(data, isSportsBdlEnabled())
        if (!tick) return
        setLive((prev) => {
          const liveScore = newerSportsScoreTick(
            prev[id]?.liveScore,
            tick,
            isSportsBdlEnabled()
          )
          return liveScore === prev[id]?.liveScore
            ? prev
            : {
                ...prev,
                [id]: { ...prev[id], liveScore },
              }
        })
      }
    },
  })

  // Periodic refetch while the page is visible. Nothing else re-renders an
  // idle page, so the timer is what moves games from upcoming to live to
  // finished and discovers new ones.
  const hasActive = games.some(
    (g) =>
      g.status === 'live' ||
      (g.status === 'upcoming' && g.startTime - now < 4 * HOUR_MS)
  )
  useEffect(() => {
    if (!isPageVisible) return
    const ms = hasActive ? ACTIVE_REFRESH_MS : IDLE_REFRESH_MS
    const id = setInterval(() => refresh(), ms)
    return () => clearInterval(id)
  }, [hasActive, isPageVisible, view])

  const merged: SportsScheduleResponse | undefined = useMemo(() => {
    if (!feed) return undefined
    return {
      ...feed.response,
      games: feed.games.map((g) =>
        applySportsLive(
          g,
          live[g.id],
          feed.snapshotTimes[g.id],
          isSportsBdlEnabled()
        )
      ),
      nextCursor: feed.cursor,
    }
  }, [feed, live])

  return {
    schedule: merged,
    rail,
    loading: loading && !feed,
    /** A read of the feed is in flight: the first, or a refresh (loadMore waits for it). */
    refreshing: loading,
    refresh,
    loadMore,
    hasMore: !!feed?.cursor,
  }
}
