import type { Contract } from 'common/contract'
import { ENV } from 'common/envs/constants'
import { raceSessionEvents } from 'common/race-weekends'
import { canBetOnScheduledGame } from 'common/sports-game-feed'
import { compareSpotlight, selectSpotlight } from 'common/sports-spotlight'
import { WELCOME_FLOW_TOPICS } from 'common/topics'
import { sportsWindow, welcomeSlate } from 'common/welcome-picks'
import { api } from 'web/lib/api/api'
import {
  NATIONAL_2028,
  OFFICIAL_PRESIDENT_2028,
} from 'web/lib/politics/elections-2028-config'

const dev = ENV === 'DEV'
export const minimumTraders = dev ? 1 : 10

// These are only starting points. All candidates go through the same
// eligibility checks as the live feeds, including the reserve questions.
const presidents = dev
  ? ['tnRuLRCZ5s', 'potus28dem', 'ZPCpuUlsOz']
  : [
      OFFICIAL_PRESIDENT_2028,
      NATIONAL_2028.president,
      NATIONAL_2028.party,
      NATIONAL_2028.demNominee,
      NATIONAL_2028.gopNominee,
      NATIONAL_2028.popularVote,
    ]
const featured = dev
  ? ['MOsknLBA2Bj5lemuqMRS', 'movAcad27z', 'qLZtRZtzRR'] // Mars, Oscars, Moon
  : [
      '4YNAbhWwcXPPTCHFp9i1', // A human walks on the Moon again
      'tyNgzgQQQc', // Avengers opening weekend
      'ndaMCVL3EQpIMT6HiyKM', // Starship reaches Mars
      'b1qv2ugjdp', // MrBeast gets a billion views on one video
      'ZSE0y5U9C9', // Half-Life 3
      'A319ydGB1B7f4PMOROL3', // Make a full movie from a prompt
    ]
const topicIds = (...names: string[]) =>
  WELCOME_FLOW_TOPICS.filter((t) => names.includes(t.name))
    .map((t) => t.groupId)
    .join(',')
const groups = dev
  ? {
      sports:
        '437ba66d-e96c-436e-9227-a5552ea6c555,d489c4e4-ec93-4473-845d-12537350cfee,IOffGO7C9c0dfDura9Yn',
      politics: 'iSWHIw6Xo1RkPq4Zh77m,ea4cc3cb-37d0-4977-a2c9-163f9d92bca0',
      other:
        '42730330-3904-476f-861f-c4ba083d7199,VHixvK7pSgOX7OdR1OLN,eTLPaK6lRxfzvMtGwUY3,S47jVEz8rNsRJvfNtWqR',
    }
  : {
      sports: topicIds('Sports'),
      politics: topicIds('Politics'),
      other: topicIds('Movies & TV', 'Music', 'Culture', 'Gaming', 'Science'),
    }

async function sportsIds(signal: AbortSignal) {
  const schedule = await api(
    'sports-schedule',
    { sport: 'all', daysAhead: 7, limit: 80, includeRelated: false },
    { signal }
  )
  const now = Date.now()
  const games = schedule.games.filter(
    (game) =>
      game.kickoffKnown &&
      !game.isCanceled &&
      !game.reportedFinal &&
      game.gameState !== 'postponed' &&
      game.gameState !== 'suspended' &&
      canBetOnScheduledGame(game, now)
  )
  const events = [
    ...games,
    ...raceSessionEvents(schedule.raceWeekends ?? []),
  ].filter((item) => item.status === 'upcoming')
  // Give each window its own shortlist, even on a busy match day.
  return [0, 1, 2].flatMap((band) => {
    const items = events.filter(
      (item) => sportsWindow(item.startTime, now) === band
    )
    const ranked = [...selectSpotlight(items), ...items.sort(compareSpotlight)]
    const ids = ranked.flatMap((item) =>
      'session' in item ? item.session.markets.map((m) => m.id) : [item.id]
    )
    return Array.from(new Set(ids)).slice(0, 6)
  })
}

// A failed schedule, category search or lookup must not remove the other
// slots. Start the independent requests during the practice step.
async function fetchSlate() {
  const search = (gids: string, sports = false) =>
    api(
      'search-markets-full',
      {
        term: '',
        filter: sports ? 'closing-week' : 'open',
        sort: sports && !dev ? '24-hour-vol' : 'score',
        contractType: sports ? 'ALL' : 'BINARY',
        token: 'MANA',
        limit: sports ? 32 : 48,
        gids,
      },
      { signal: AbortSignal.timeout(4000) }
    ).catch(() => [])
  const [sports, politics, other, specials] = await Promise.all([
    search(groups.sports, true),
    search(groups.politics),
    search(groups.other),
    sportsIds(AbortSignal.timeout(2400))
      .catch(() => [])
      .then(async (games) => {
        const contracts = await api(
          'markets-by-ids',
          { ids: [...games, ...presidents, ...featured] },
          { signal: AbortSignal.timeout(3000) }
        ).catch(() => [])
        const byId = new Map(contracts.map((c) => [c.id, c]))
        const ordered = (ids: string[]): Contract[] =>
          ids.flatMap((id) => byId.get(id) ?? [])
        return {
          games: ordered(games),
          election: ordered(presidents),
          featured: ordered(featured),
        }
      }),
  ])
  return welcomeSlate(
    {
      sports: [...specials.games, ...sports],
      election: specials.election,
      politics,
      featured: specials.featured,
      other,
    },
    Date.now(),
    minimumTraders
  )
}

// Practice prefetch and an immediate Next click can overlap. Share the
// request, never cache the result across sessions or for a different user.
const pending = new Map<string, ReturnType<typeof fetchSlate>>()
export function loadWelcomeSlate(userKey: string) {
  const request = pending.get(userKey)
  if (request) return request
  const load = fetchSlate().finally(() => pending.delete(userKey))
  pending.set(userKey, load)
  return load
}
