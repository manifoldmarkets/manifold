import { useMemo, useState } from 'react'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { Contract, isMultiCpmm, isSportsContract } from 'common/contract'
import { toOfficialGame } from 'common/sports-official-game'
import { relatedGroupForLink, RelatedRef } from 'common/sports-schedule'
import {
  applySportsLive,
  decodeSportsScoreTick,
  newerSportsScoreTick,
  SportsScoreTick,
} from 'common/sports-schedule-live'
import { GameLinkedMarkets } from 'web/components/sports/game-related-markets'
import { GameScoreSummary } from 'web/components/sports/game-row'
import { isOfficialSportsMarket } from 'web/components/sports/sports-market-badge'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useIsClient } from 'web/hooks/use-is-client'

// About a week of a busy sport's games after the live ones.
const GAME_PAGE_GAMES = 60

/**
 * An official (@ManifoldSports) game market's score and status, kept live,
 * and the Props & more list its card has on the sports pages. Nothing for
 * any other market.
 */
export function SportsGameSummary(props: { contract: Contract }) {
  const { contract } = props
  const bdl = isSportsBdlEnabled()
  const base = useMemo(() => officialGame(contract, bdl), [contract, bdl])
  // Scores arrive on their own topic, between contract updates.
  const [tick, setTick] = useState<SportsScoreTick>()
  const listening = !!base && base.status !== 'finished'
  useApiSubscription({
    topics: listening ? [`contract/${contract.id}/sports-live`] : [],
    enabled: listening,
    onBroadcast: ({ data }) => {
      const next = decodeSportsScoreTick(data, bdl)
      if (next) setTick((prev) => newerSportsScoreTick(prev, next, bdl))
    },
  })
  // The game's props are the schedule's matching (official lines, linked
  // markets, community markets naming both teams). One request per sport,
  // the same for each of its games (so it's shared in the cache): every live
  // game, the next GAME_PAGE_GAMES and the recent results. Further out, the
  // markets linked to it.
  const schedule = useAPIGetter(
    'sports-schedule',
    base ? { sport: base.sport, limit: GAME_PAGE_GAMES } : undefined,
    undefined,
    `sports-game-page-${base?.sport ?? ''}`,
    !!base
  )
  const listed = schedule.data
    ? [...schedule.data.games, ...(schedule.data.results ?? [])].find(
        (g) => g.id === contract.id
      )
    : undefined
  const links = useAPIGetter(
    'get-market-links',
    { contractId: contract.id },
    undefined,
    `sports-game-links-${contract.id}`,
    !!base && !listed && (!!schedule.data || !!schedule.error)
  )
  // Times and "in 3h" are the visitor's: the server's HTML holds the space.
  const isClient = useIsClient()
  if (!base) return null
  if (!isClient)
    return (
      <div
        aria-hidden
        className="border-ink-200 bg-canvas-0 h-[7.25rem] rounded-xl border"
      />
    )
  const game = applySportsLive(
    base,
    tick ? { liveScore: tick } : undefined,
    0,
    bdl
  )
  const related: RelatedRef[] | undefined =
    listed?.related ??
    (links.data
      ? links.data.children.map((child) => ({
          id: child.id,
          group: relatedGroupForLink(child.relation),
          kind: 'linked' as const,
        }))
      : links.error
      ? []
      : undefined)
  return (
    <GameScoreSummary game={game}>
      {related && <GameLinkedMarkets game={{ ...game, related }} />}
    </GameScoreSummary>
  )
}

function officialGame(contract: Contract, bdl: boolean) {
  if (
    !isSportsContract(contract) ||
    !isOfficialSportsMarket(contract) ||
    !isMultiCpmm(contract)
  )
    return null
  return toOfficialGame(
    contract,
    contract.answers,
    [],
    undefined,
    Date.now(),
    bdl
  )
}
