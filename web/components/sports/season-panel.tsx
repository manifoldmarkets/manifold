import { ArrowRightIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import Link from 'next/link'
import {
  createContext,
  ReactNode,
  SetStateAction,
  useEffect,
  useRef,
  useState,
} from 'react'
import { TbTrophy } from 'react-icons/tb'
import { useContractUpdates } from 'client-common/hooks/use-contract-updates'
import { BdlLeagueKey } from 'common/bdl/leagues'
import { Contract, contractPath } from 'common/contract'
import { getGameDisplayTeams } from 'common/sports-game-feed'
import { formatFeedPrice } from 'common/sports-price'
import { ScheduleGame } from 'common/sports-schedule'
import { spotlightLabel } from 'common/sports-spotlight'
import { removeEmojis } from 'common/util/string'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { api } from 'web/lib/api/api'
import { useHidesBlocked } from './blocked-topics'
import { TeamBadge } from './game-row'
import {
  nextFixture,
  pickWinnerMarket,
  Winner,
  winnerMarkets,
} from './season-winner'
import { SportNavIcon } from './sport-nav-icon'
import { FixtureTime } from './sports-spotlight'

// Off-season pages include the community lists under the feature. Don't
// repeat the featured contract in Closing this week, Trending or Futures.
export const HiddenWinnerIds = createContext<ReadonlySet<string>>(new Set())

function useWinner(sport: string, league?: BdlLeagueKey) {
  const markets = winnerMarkets(sport, league)
  const key = markets.map((m) => m.id).join(',')
  const hides = useHidesBlocked()
  const visible = useIsPageVisible()
  const [contracts, setContracts] = useState<Contract[]>()
  const revision = useRef(0)

  // The socket updates the displayed contract. Recheck availability and
  // queued tournaments on return and periodically in case an update was missed.
  useEffect(() => {
    if (!key || !visible) return
    const ids = key.split(',')
    let controller: AbortController | undefined
    const refresh = async () => {
      const request = ++revision.current
      const read = new AbortController()
      controller = read
      const timeout = setTimeout(() => read.abort(), 10_000)
      const data = await api(
        'markets-by-ids',
        { ids },
        {
          signal: read.signal,
          cache: 'no-store',
        }
      ).catch(() => [])
      clearTimeout(timeout)
      if (request === revision.current) setContracts(data)
    }
    void refresh()
    const timer = setInterval(refresh, 60_000)
    return () => {
      revision.current++
      controller?.abort()
      clearInterval(timer)
    }
  }, [key, visible])

  const now = Date.now()
  const winner = pickWinnerMarket(markets, contracts ?? [], hides, now)
  // Cached discovery lists can predate a resolution, deletion or close.
  const excluded = new Set(
    contracts &&
      markets
        .filter(
          (m) =>
            m.id === winner?.contract.id ||
            !pickWinnerMarket([m], contracts, hides, now)
        )
        .map((m) => m.id)
  )
  const update = (value: SetStateAction<Contract>) => {
    // A response already in flight mustn't bring a resolved market back.
    revision.current++
    setContracts((current) =>
      current?.map((c) =>
        c.id !== winner?.contract.id
          ? c
          : typeof value === 'function'
          ? value(c)
          : value
      )
    )
  }
  return { winner, update, excluded, loading: !!key && !contracts }
}

export function SeasonFeature(props: {
  sport: string
  league?: BdlLeagueKey
  games: ScheduleGame[]
  featuredId?: string
  wide?: boolean
  children: ReactNode
}) {
  const { sport, league, games, featuredId, wide, children } = props
  const { winner, update, excluded, loading } = useWinner(sport, league)
  const next =
    wide && featuredId && !winner
      ? nextFixture(games, featuredId, Date.now())
      : undefined
  const expires =
    winner?.contract.closeTime ??
    (next && Math.min(next.startTime, next.closeTime))
  const [ticks, tick] = useState(0)
  useEffect(() => {
    if (expires == null) return
    // The schedule and market don't necessarily get an update at close.
    const timer = setTimeout(
      () => tick((n) => n + 1),
      Math.min(2_147_483_647, Math.max(0, expires - Date.now()))
    )
    return () => clearTimeout(timer)
  }, [expires, ticks])
  const card = winner ? (
    <WinnerCard key={winner.contract.id} winner={winner} update={update} />
  ) : loading && wide ? (
    <div
      aria-hidden
      className="bg-ink-50 rounded-2xl motion-safe:animate-pulse"
    />
  ) : next ? (
    <FixtureCard key={next.id} game={next} />
  ) : null

  if (!featuredId)
    return (
      <HiddenWinnerIds.Provider value={excluded}>
        {card && <div className="@container/winner">{card}</div>}
        {children}
      </HiddenWinnerIds.Provider>
    )
  return (
    <div
      className={clsx(
        'grid min-w-0 gap-3.5',
        wide && card ? 'grid-cols-[minmax(0,5fr)_minmax(0,3fr)]' : 'grid-cols-1'
      )}
    >
      <div className="flex min-w-0 flex-col">{children}</div>
      {card}
    </div>
  )
}

const panel =
  'group border-primary-200 from-primary-50 via-canvas-0 to-canvas-0 hover:border-primary-400 focus-visible:ring-primary-500 flex min-w-0 flex-col justify-between gap-3 rounded-2xl border bg-gradient-to-br p-4 transition-colors focus-visible:ring-2 sm:px-5'

function Footer({ children }: { children: ReactNode }) {
  return (
    <span className="border-ink-100 text-primary-700 flex items-center justify-between gap-2 border-t pt-3 text-xs font-medium">
      {children}
      <ArrowRightIcon
        aria-hidden
        className="h-4 w-4 shrink-0 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5"
      />
    </span>
  )
}

function WinnerCard(props: {
  winner: Winner
  update: (value: SetStateAction<Contract>) => void
}) {
  const { market, contract, leaders } = props.winner
  useContractUpdates<Contract>(contract, props.update)
  const teams = market.teams && !contract.answers.some((a) => a.isOther)
  return (
    <Link
      href={contractPath(contract)}
      className={clsx(
        panel,
        '@[42rem]/winner:grid @[42rem]/winner:grid-cols-2 @[42rem]/winner:items-center @[42rem]/winner:gap-x-10'
      )}
    >
      <span className="text-ink-600 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs font-medium">
        <span className="text-primary-700 flex items-center gap-1.5">
          <TbTrophy aria-hidden className="h-4 w-4" />
          {market.label}
        </span>
        <span className="truncate">
          Community · @{contract.creatorUsername}
        </span>
      </span>
      <span className="text-ink-900 line-clamp-2 break-words text-base font-semibold leading-snug sm:text-lg">
        {removeEmojis(contract.question) || contract.question}
      </span>
      <span className="@[42rem]/winner:col-start-2 @[42rem]/winner:row-span-3 @[42rem]/winner:row-start-1 flex min-w-0 flex-col gap-2.5">
        {leaders.map((answer) => (
          <span key={answer.id} className="flex flex-col gap-1.5">
            <span className="text-ink-900 flex justify-between gap-3 text-sm font-medium">
              <span className="truncate">{answer.text}</span>
              <span className="font-semibold tabular-nums">
                {formatFeedPrice(answer.prob)}
              </span>
            </span>
            <span aria-hidden className="bg-ink-100 h-[5px] rounded-full">
              <span
                className="bg-primary-500 block h-full rounded-full motion-safe:transition-[width]"
                style={{ width: `${answer.prob * 100}%` }}
              />
            </span>
          </span>
        ))}
      </span>
      <Footer>
        View all {contract.answers.length} {teams ? 'teams' : 'outcomes'} and
        rules
      </Footer>
    </Link>
  )
}

// A shortcut only. The fixture keeps its one ticket and anchor on the day board.
function FixtureCard({ game }: { game: ScheduleGame }) {
  const { family, league } = spotlightLabel(game)
  return (
    <Link href={contractPath(game)} className={panel}>
      <span className="text-primary-700 flex min-w-0 items-center gap-1.5 text-xs font-medium">
        <SportNavIcon sport={family} className="h-4 w-4 shrink-0" />
        Up next
        <span className="text-ink-600 ml-auto truncate">{league}</span>
      </span>
      <span className="text-ink-900 text-base font-semibold">
        <FixtureTime item={game} />
      </span>
      <span className="text-ink-900 flex flex-col gap-3 text-sm font-medium">
        {getGameDisplayTeams(game).map(({ team }) => (
          <span key={team.answerId} className="flex items-center gap-2">
            <TeamBadge team={team} />
            <span className="truncate">{team.name}</span>
            <span className="ml-auto font-semibold tabular-nums">
              {formatFeedPrice(team.prob)}
            </span>
          </span>
        ))}
        {game.draw && (
          <span className="text-ink-600 flex justify-between pl-10">
            {game.draw.label ?? 'Draw'}
            <span className="font-semibold tabular-nums">
              {formatFeedPrice(game.draw.prob)}
            </span>
          </span>
        )}
      </span>
      <Footer>View matchup and rules</Footer>
    </Link>
  )
}
