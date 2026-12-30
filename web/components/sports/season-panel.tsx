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
  openWinners,
  Winner,
  winnerMarkets,
} from './season-winner'
import { SportNavIcon } from './sport-nav-icon'
import { FixtureTime } from './sports-spotlight'

// Reserve the whole slate before off-season discovery rows mount. Moving IDs
// between the feature and a list can unmount a row with an open trade ticket.
export const HiddenWinnerIds = createContext<ReadonlySet<string>>(new Set())

function useWinner(sport: string, league?: BdlLeagueKey) {
  const markets = winnerMarkets(sport, league)
  const key = markets.map((m) => m.id).join(',')
  const hides = useHidesBlocked()
  const visible = useIsPageVisible()
  const [contracts, setContracts] = useState<Contract[]>()
  const changed = useRef(new Set<string>())

  // Recheck on return and periodically for missed updates. Keep any newer
  // socket state received during a read, including a queued title resolving.
  useEffect(() => {
    if (!key || !visible) return
    const ids = key.split(',')
    let controller: AbortController | undefined
    const refresh = async () => {
      const duringRead = new Set<string>()
      changed.current = duringRead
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
      if (duringRead !== changed.current) return
      changed.current = new Set()
      setContracts((current) =>
        ids.flatMap((id) => {
          const source = duringRead.has(id) ? current : data
          return source?.find((c) => c.id === id) ?? []
        })
      )
    }
    void refresh()
    const timer = setInterval(refresh, 60_000)
    return () => {
      changed.current = new Set()
      controller?.abort()
      clearInterval(timer)
    }
  }, [key, visible])

  const now = Date.now()
  const winners = openWinners(markets, contracts ?? [], hides, now)
  const update = (id: string, value: SetStateAction<Contract>) => {
    changed.current.add(id)
    setContracts((current) =>
      current?.map((c) =>
        c.id !== id ? c : typeof value === 'function' ? value(c) : value
      )
    )
  }
  const subscriptions = winners.map(({ contract }) => (
    <WinnerUpdates
      key={contract.id}
      contract={contract}
      update={(value) => update(contract.id, value)}
    />
  ))
  const excluded = new Set(markets.map((m) => m.id))
  return { winners, subscriptions, excluded, loading: !!key && !contracts }
}

function WinnerUpdates(props: {
  contract: Contract
  update: (value: SetStateAction<Contract>) => void
}) {
  useContractUpdates(props.contract, props.update)
  return null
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
  const { winners, subscriptions, excluded, loading } = useWinner(sport, league)
  const [winner, ...others] = winners
  // Base the split on the schedule alone. Without a fallback, the winner
  // goes below the game, so late reads and expiry never shift its buttons.
  const next =
    wide && featuredId ? nextFixture(games, featuredId, Date.now()) : undefined
  const expires = Math.min(
    ...winners.map((w) => w.contract.closeTime ?? Infinity),
    next?.startTime ?? Infinity,
    next?.closeTime ?? Infinity
  )
  const [ticks, tick] = useState(0)
  useEffect(() => {
    if (!Number.isFinite(expires)) return
    // The schedule and market don't necessarily get an update at close.
    const timer = setTimeout(
      () => tick((n) => n + 1),
      Math.min(2_147_483_647, Math.max(0, expires - Date.now()))
    )
    return () => clearTimeout(timer)
  }, [expires, ticks])
  const card = winner ? (
    <WinnerCard key={winner.contract.id} winner={winner} />
  ) : loading && next ? (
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
        {subscriptions}
        {card && (
          <div className="@container/winner">
            {card}
            {others.length > 0 && (
              <details className="text-ink-700 mt-2 text-sm">
                <summary className="hover:text-primary-700 cursor-pointer py-1 font-medium">
                  More winner markets ({others.length})
                </summary>
                {others.map(({ contract: c }) => (
                  <Link
                    key={c.id}
                    href={contractPath(c)}
                    className="text-primary-700 block py-2 hover:underline"
                  >
                    {c.question}
                  </Link>
                ))}
              </details>
            )}
          </div>
        )}
        {children}
      </HiddenWinnerIds.Provider>
    )
  return (
    <div
      className={clsx(
        'grid min-w-0 gap-3.5',
        next
          ? 'grid-cols-[minmax(0,5fr)_minmax(0,3fr)]'
          : '@container/winner grid-cols-1'
      )}
    >
      <div className="flex min-w-0 flex-col self-start">{children}</div>
      {subscriptions}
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

function WinnerCard({ winner }: { winner: Winner }) {
  const { market, contract, leaders } = winner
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
