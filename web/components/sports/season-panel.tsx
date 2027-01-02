import { ArrowRightIcon, ExternalLinkIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import Link from 'next/link'
import {
  createContext,
  ReactNode,
  SetStateAction,
  useContext,
  useEffect,
  useMemo,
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
import {
  AnswerSelection,
  MultiChoiceTradeDialog,
} from 'web/components/bet/bet-dialog'
import { Button } from 'web/components/buttons/button'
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
import { sportsViewHref } from './sports-navigation'
import { FixtureTime } from './sports-spotlight'

// Reserve the whole slate before off-season discovery rows mount. Moving IDs
// between the feature and a list can unmount a row with an open trade ticket.
export const HiddenWinnerIds = createContext<ReadonlySet<string>>(new Set())

function useWinner(markets: ReturnType<typeof winnerMarkets>) {
  const key = markets.map((m) => m.id).join(',')
  const hides = useHidesBlocked()
  const visible = useIsPageVisible()
  const [contracts, setContracts] = useState<Contract[]>()
  const pending = useRef<Array<(c: Contract) => Contract>>()

  // Recheck on return and periodically for missed updates. Keep any newer
  // socket state received during a read, including a queued title resolving.
  useEffect(() => {
    if (!key) {
      // When the official title takes over, discard the old quotes. A
      // returning community card must wait for a fresh read.
      setContracts(undefined)
      return
    }
    if (!visible) return
    const ids = key.split(',')
    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout>
    let retry = 10_000
    const refresh = async () => {
      const duringRead: Array<(c: Contract) => Contract> = []
      pending.current = duringRead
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
      ).catch(() => undefined)
      clearTimeout(timeout)
      if (duringRead !== pending.current) return
      pending.current = undefined
      if (!data) {
        // Failed polls aren't a signal to retire a market. Existing cards
        // still get live updates and expire on their own close timers.
        setContracts((current) => current ?? [])
        timer = setTimeout(refresh, retry)
        retry = Math.min(60_000, retry * 2)
        return
      }
      retry = 10_000
      timer = setTimeout(refresh, 60_000)
      // Replay partial socket updates on the fresh records. A price change
      // can't revive an omitted market or mask a freshly fetched resolution.
      setContracts(
        data.map((c) => duringRead.reduce((v, patch) => patch(v), c))
      )
    }
    void refresh()
    return () => {
      pending.current = undefined
      controller?.abort()
      clearTimeout(timer)
    }
  }, [key, visible])

  const now = Date.now()
  const winners = openWinners(markets, contracts ?? [], hides, now)
  const update = (id: string, value: SetStateAction<Contract>) => {
    const patch = (c: Contract) =>
      c.id !== id ? c : typeof value === 'function' ? value(c) : value
    pending.current?.push(patch)
    setContracts((current) => current?.map(patch))
  }
  const subscriptions = winners.map(({ contract }) => (
    <WinnerUpdates
      key={contract.id}
      contract={contract}
      update={(value) => update(contract.id, value)}
    />
  ))
  const excluded = useMemo(() => new Set(key ? key.split(',') : []), [key])
  return { winners, subscriptions, excluded, loading: !!key && !contracts }
}

function WinnerUpdates(props: {
  contract: Contract
  update: (value: SetStateAction<Contract>) => void
}) {
  useContractUpdates(props.contract, props.update)
  return null
}

function useExpiry(expires: number) {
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
}

type WinnerChoice = AnswerSelection | 'all'
const SeasonContext = createContext<{
  winners: Winner[]
  excluded: ReadonlySet<string>
  loading: boolean
  open: (choice: WinnerChoice) => void
} | null>(null)

// The subscription and ticket belong to the sport, not its featured fixture.
// Preserve the draft across schedule refreshes, even the first or last game.
export function SeasonMarkets(props: {
  sport: string
  league?: BdlLeagueKey
  enabled: boolean
  children: ReactNode
}) {
  const { sport, league, enabled, children } = props
  const { winners, subscriptions, excluded, loading } = useWinner(
    enabled ? winnerMarkets(sport, league) : []
  )
  useExpiry(Math.min(...winners.map((w) => w.contract.closeTime ?? Infinity)))
  const featured = winners[0]?.contract
  const [ticket, setTicket] = useState<{
    contractId: string
    choice: WinnerChoice
  }>()
  const open = (choice: WinnerChoice) => {
    if (featured?.closeTime != null && featured.closeTime > Date.now())
      setTicket({ contractId: featured.id, choice })
  }
  // A higher-priority tournament can return on the next poll. Keep the
  // user's original selection while its own market is still tradable.
  const contract =
    ticket && winners.find((w) => w.contract.id === ticket.contractId)?.contract
  useEffect(() => {
    if (ticket && !contract) setTicket(undefined)
  }, [ticket, contract])

  return (
    <SeasonContext.Provider value={{ winners, excluded, loading, open }}>
      {children}
      {subscriptions}
      {contract && ticket && (
        <MultiChoiceTradeDialog
          key={contract.id}
          contract={contract}
          open
          setOpen={(open) => {
            if (!open) setTicket(undefined)
          }}
          initialSelection={ticket.choice === 'all' ? undefined : ticket.choice}
          sort="prob-desc"
          trackingLocation="sports community winner"
        />
      )}
    </SeasonContext.Provider>
  )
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
  const season = useContext(SeasonContext)
  // Keyed by featured game. Pin its initial layout until the hero changes,
  // even as a backup kicks off, another page loads or a winner resolves.
  const next = featuredId
    ? nextFixture(games, featuredId, Date.now())
    : undefined
  const [hasSide] = useState(!!next)
  const split = wide && hasSide
  useExpiry(Math.min(next?.startTime ?? Infinity, next?.closeTime ?? Infinity))
  if (!season) return <>{children}</>
  const { winners, loading, excluded, open } = season
  const [winner, ...others] = winners
  const card = winner ? (
    <WinnerCard key={winner.contract.id} winner={winner} open={open} />
  ) : loading && split ? (
    <div
      aria-hidden
      className="bg-ink-50 rounded-2xl motion-safe:animate-pulse"
    />
  ) : split && next ? (
    <FixtureCard key={next.id} game={next} />
  ) : split ? (
    <Link className={panel} href={sportsViewHref(sport, 'futures', league)}>
      <TbTrophy aria-hidden className="text-primary-600 h-6 w-6" />
      <span className="text-ink-900 text-lg font-semibold">
        Explore season and tournament markets
      </span>
      <Footer>Browse futures</Footer>
    </Link>
  ) : null

  if (!featuredId)
    return (
      <HiddenWinnerIds.Provider value={excluded}>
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
        split
          ? 'grid-cols-[minmax(0,5fr)_minmax(0,3fr)]'
          : '@container/winner grid-cols-1'
      )}
    >
      <div className="flex min-w-0 flex-col self-start">{children}</div>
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

function WinnerCard({
  winner,
  open,
}: {
  winner: Winner
  open: (choice: WinnerChoice) => void
}) {
  const { market, contract, leaders, answerCount } = winner
  const teams = market.teams && !contract.answers.some((a) => a.isOther)
  return (
    <section
      aria-label={market.label}
      className={clsx(
        panel,
        '@[42rem]/winner:grid @[42rem]/winner:grid-cols-2 @[42rem]/winner:items-center @[42rem]/winner:gap-x-10 focus-within:border-primary-400 relative isolate'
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
      <Link
        href={contractPath(contract)}
        className="text-ink-900 hover:text-primary-700 line-clamp-2 break-words text-base font-semibold leading-snug after:absolute after:inset-0 hover:underline sm:text-lg"
      >
        {removeEmojis(contract.question) || contract.question}
      </Link>
      <div className="@[42rem]/winner:col-start-2 @[42rem]/winner:row-span-3 @[42rem]/winner:row-start-1 flex min-w-0 flex-col gap-2">
        {leaders.map((answer) => (
          <div
            key={answer.id}
            className="[&:has(button:last-child:is(:hover,:focus-visible,:active))]:bg-scarlet-500/10 -mx-2 -my-0.5 flex items-center gap-3 rounded-lg px-2 py-0.5 transition-colors [&:has(button:first-child:is(:hover,:focus-visible,:active))]:bg-teal-500/10"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className="text-ink-900 flex items-baseline justify-between gap-2 text-sm font-medium">
                <span title={answer.text} className="line-clamp-2 break-words">
                  {answer.text}
                </span>
                <span className="shrink-0 font-semibold tabular-nums">
                  {formatFeedPrice(answer.prob)}
                </span>
              </span>
              <span aria-hidden className="bg-ink-100 h-1 rounded-full">
                <span
                  className="bg-primary-500 block h-full rounded-full motion-safe:transition-[width]"
                  style={{ width: `${answer.prob * 100}%` }}
                />
              </span>
            </div>
            <div className="flex shrink-0 gap-1.5">
              {(['YES', 'NO'] as const).map((outcome) => {
                const yes = outcome === 'YES'
                const label = yes ? 'Yes' : 'No'
                return (
                  <Button
                    key={outcome}
                    type="button"
                    size="xs"
                    color={yes ? 'green-outline' : 'red-outline'}
                    className="relative min-h-[38px] w-12 font-semibold"
                    aria-haspopup="dialog"
                    aria-label={`Bet ${label} on ${answer.text}`}
                    onClick={() => open({ answerId: answer.id, outcome })}
                  >
                    {label}
                  </Button>
                )
              })}
            </div>
          </div>
        ))}
      </div>
      <div className="border-ink-100 flex items-center justify-between gap-2 border-t pt-1 text-xs font-medium">
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => open('all')}
          className="text-primary-700 relative flex items-center gap-1.5 py-2 hover:underline"
        >
          View all {answerCount} {teams ? 'teams' : 'outcomes'}
          <ArrowRightIcon aria-hidden className="h-4 w-4" />
        </button>
        <Link
          href={contractPath(contract)}
          className="text-ink-600 hover:text-primary-700 relative flex items-center gap-1 py-2 hover:underline"
        >
          Rules <ExternalLinkIcon aria-hidden className="h-3.5 w-3.5" />
        </Link>
      </div>
    </section>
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
