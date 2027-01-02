import { ChevronRightIcon, HeartIcon } from '@heroicons/react/solid'
import { HeartIcon as OutlineHeartIcon } from '@heroicons/react/outline'
import clsx from 'clsx'
import Link from 'next/link'
import { ReactNode, useId, useState } from 'react'
import { formatJustTime } from 'client-common/lib/time'
import {
  driverCode,
  RACE_CARD_LEADERS,
  raceDisplayName,
  RaceMarketRef,
  RaceSessionEvent,
  topRaceMarket,
} from 'common/race-weekends'
import { readableTextColor } from 'common/sports-team-colors'
import { shortFormatNumber } from 'common/util/format'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import {
  GameLinkedMarkets,
  RelatedHost,
} from 'web/components/sports/game-related-markets'
import {
  CARD_WHEN,
  FixtureActivity,
  LIST_ROW,
  ListPropsToggle,
  ListPropsTray,
  PriceChip,
  TAP_AREA_CLASS,
} from 'web/components/sports/game-row'
import { SportsAnswerBetDialog } from './sports-bet-panel'
import {
  isOfficialSportsMarket,
  SportsMarketBadge,
} from './sports-market-badge'
import { LeagueLink } from './league-link'
import { useUser } from 'web/hooks/use-user'
import { firebaseLogin } from 'web/lib/firebase/users'
import { track } from 'web/lib/service/analytics'

export const marketPath = (
  m: Pick<RaceMarketRef, 'creatorUsername' | 'slug'>
) => `/${m.creatorUsername}/${m.slug}`

/** Where a session's card is, so the featured session can point at it. */
export const raceSessionAnchor = (id: string) =>
  `f1-${id.replace(/[^a-z0-9]+/gi, '-')}`

/** "Mexico City Grand Prix qualifying": the session, for screen readers. */
export const sessionTitle = (e: RaceSessionEvent) =>
  `${raceDisplayName(e.weekend.name)} ${e.session.label.toLowerCase()}`

/**
 * What a session's props and side markets hang under: its winner market, which
 * a market made from "Add a market" links to.
 */
export function relatedHost(e: RaceSessionEvent): RelatedHost | undefined {
  const main = e.session.markets[0]
  if (!main) return undefined
  return {
    id: main.id,
    sport: 'f1',
    question: `${e.weekend.name} ${e.session.label.toLowerCase()}`,
    closeTime: e.closeTime,
    related: e.session.related ?? [],
  }
}

/**
 * A bet on one driver of one market, from any chip or tile on the card.
 * `onClose` runs when the dialog closes, so the caller can re-read prices.
 */
export function useDriverBet(location: string, onClose?: () => void) {
  const user = useUser()
  const [bet, setBet] = useState<{ contractId: string; answerId: string }>()
  const open = (contractId: string, answerId: string) => {
    if (!user) {
      firebaseLogin()
      return
    }
    track('bet intent', { location, outcome: 'driver' })
    setBet({ contractId, answerId })
  }
  // Kept outside the clickable rows: clicks in a portal still bubble up the
  // React tree.
  const dialog = bet && (
    <SportsAnswerBetDialog
      contractId={bet.contractId}
      answerId={bet.answerId}
      onClose={() => {
        setBet(undefined)
        onClose?.()
      }}
    />
  )
  return { open, dialog }
}

export type OnBet = (contractId: string, answerId: string) => void

/** A heart on F1 markets, as on a game card. */
export type MarketLike = {
  liked: boolean
  disabled: boolean
  toggle: () => void
}
/** The heart for some of a weekend's markets, as `raceHeart` decides it. */
export type LikeFor = (ids: string[], target: string) => MarketLike

/**
 * An F1 session in the game feed, like a game: when it starts, its first
 * market's favourites to bet on as a game card's teams, the session's other
 * market on a line, and the markets people made about it.
 */
export function RaceSessionCard(props: {
  event: RaceSessionEvent
  variant?: 'card' | 'compact'
  /** Say it's Formula 1, as a game card says its league. */
  showLeague?: boolean
  likeFor?: LikeFor
}) {
  const { event, variant = 'card', showLeague, likeFor } = props
  const { session, weekend } = event
  const [main, ...others] = session.markets
  // The compact row's props, opened from its "+n".
  const [propsOpen, setPropsOpen] = useState(false)
  const trayId = useId()
  // What it's traded and ranked by, and where its link goes.
  const top = topRaceMarket(session)
  const host = relatedHost(event)
  const bet = useDriverBet(`sports f1 ${variant}`)
  // A finished session can reach Results while only its podium has settled.
  // Never offer the other market there, even if it still has prices.
  const betFor = (market: RaceMarketRef) => {
    if (
      market.isResolved ||
      event.status === 'finished' ||
      !(event.closeTime > Date.now())
    )
      return undefined
    return (answerId: string) => {
      // The schedule can still be on screen when the session closes.
      if (event.closeTime > Date.now()) bet.open(market.id, answerId)
    }
  }
  const title = sessionTitle(event)
  const like =
    likeFor && top
      ? likeFor(
          session.markets.map((m) => m.id),
          top.id
        )
      : undefined
  const name = raceDisplayName(weekend.name)
  // "F1", its titles' label: "Formula 1" wraps a half-width card's header.
  const league = showLeague && <LeagueLink league="f1" className="text-sm" />
  // The board tile: two drivers, as a game has two teams (side by side once
  // the tile is 34rem wide), and a line for every other market. The heading
  // opens the first market, which the chevron doesn't when another is more
  // traded (F4222-08).
  const body = main && (
    <>
      <h3 className="text-ink-900 truncate text-sm font-semibold leading-snug">
        <Link href={marketPath(main)} className="hover:text-primary-700">
          {name}
          <span className="text-ink-500 font-normal"> · {main.label}</span>
        </Link>
      </h3>
      <div className="@[34rem]/tile:grid-cols-2 @[34rem]/tile:gap-x-6 grid min-w-0 gap-1.5 sm:gap-1">
        {main.leaders.slice(0, 2).map((l) => (
          <DriverLine
            key={l.answerId}
            market={main}
            leader={l}
            onBet={betFor(main)}
          />
        ))}
      </div>
      {others.map((m) => (
        <MarketLine
          key={m.id}
          market={m}
          leaders={m.leaders.slice(0, RACE_CARD_LEADERS)}
          onBet={betFor(m)}
        />
      ))}
    </>
  )

  if (variant === 'compact') {
    // A row of the board's compact list, which draws the borders: as a game's
    // row, with the session's name over its two favourites and a line for
    // each other market (the podium is nowhere else in this view).
    return (
      <section
        id={raceSessionAnchor(event.id)}
        className="@container/row scroll-mt-32"
      >
        <div className={LIST_ROW.grid}>
          <div className={LIST_ROW.meta}>
            <SessionWhen
              event={event}
              stacked
              className={clsx(LIST_ROW.when, TOP_ALIGNED)}
            />
            {/* As a game's row: the league says it's official. */}
            {(league || (main && !isOfficialSportsMarket(main))) && (
              <span className={clsx(LIST_ROW.league, TOP_ALIGNED)}>
                {league}
                {main && !isOfficialSportsMarket(main) && (
                  <SportsMarketBadge market={main} />
                )}
              </span>
            )}
          </div>
          {main && (
            <div className={clsx(LIST_ROW.body, 'flex flex-col gap-1')}>
              <h3 className="text-ink-900 truncate text-sm font-semibold leading-snug">
                <Link
                  href={marketPath(main)}
                  className="hover:text-primary-700"
                >
                  {name}
                  <span className="text-ink-500 font-normal">
                    {' '}
                    · {main.label}
                  </span>
                </Link>
              </h3>
              <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
                <div className="grid min-w-0 flex-[1_1_18rem] grid-cols-2 gap-2">
                  {main.leaders.slice(0, 2).map((l) => (
                    <DriverCell
                      key={l.answerId}
                      market={main}
                      leader={l}
                      onBet={betFor(main)}
                    />
                  ))}
                </div>
                {others.map((m) => (
                  <MarketLine
                    key={m.id}
                    market={m}
                    leaders={m.leaders.slice(0, RACE_CARD_LEADERS)}
                    onBet={betFor(m)}
                  />
                ))}
              </div>
            </div>
          )}
          <div
            role="group"
            aria-label="Session activity and actions"
            className={clsx(LIST_ROW.actions, '@[52rem]/row:self-start')}
          >
            <span className={LIST_ROW.slot}>
              {host && (
                <ListPropsToggle
                  count={host.related.length}
                  open={propsOpen}
                  onToggle={() => setPropsOpen((open) => !open)}
                  label={title}
                  trayId={trayId}
                  host={host}
                />
              )}
            </span>
            <span className={LIST_ROW.slot}>
              {like && (
                <LikeButton
                  like={like}
                  title={title}
                  className={TAP_AREA_CLASS}
                />
              )}
            </span>
            <span className={LIST_ROW.volumeSlot}>
              {top && (
                <Link
                  href={marketPath(top)}
                  aria-label={`Open ${title}, Ṁ${shortFormatNumber(
                    event.volume
                  )} traded`}
                  title={`Ṁ${shortFormatNumber(event.volume)} traded`}
                  className={clsx(
                    CONTROL_CLASS,
                    ACTION_CLASS,
                    TAP_AREA_CLASS,
                    LIST_ROW.volume
                  )}
                >
                  <span className={LIST_ROW.volumeAmount}>
                    Ṁ{shortFormatNumber(event.volume)}
                  </span>
                  <ChevronRightIcon className="h-4 w-4" aria-hidden />
                </Link>
              )}
            </span>
          </div>
        </div>
        {propsOpen && host && (
          <ListPropsTray
            id={trayId}
            host={host}
            label={title}
            onClose={() => setPropsOpen(false)}
          />
        )}
        {bet.dialog}
      </section>
    )
  }

  return (
    <div
      id={raceSessionAnchor(event.id)}
      className="@container/tile bg-canvas-0 border-ink-200 hover:border-primary-300 flex min-w-0 scroll-mt-32 flex-col overflow-hidden rounded-xl border transition-colors"
    >
      <Row className="min-h-[2.5rem] flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
          <SessionWhen event={event} className={CARD_WHEN} />
          <span className="inline-flex items-center gap-1">
            {league}
            {main && <SportsMarketBadge market={main} />}
          </span>
        </div>
        <SessionControls
          volume={event.volume}
          traders={event.uniqueBettorCount}
          market={top}
          title={title}
          like={like}
        />
      </Row>
      {body && <Col className="gap-1.5 px-3 pb-2.5 sm:gap-1">{body}</Col>}
      {host && (
        <div className="mt-auto">
          <GameLinkedMarkets game={host} label={title} />
        </div>
      )}
      {bet.dialog}
    </div>
  )
}

// A session's row is taller than a game's: when and league sit by its title.
const TOP_ALIGNED = '@[52rem]/row:self-start @[52rem]/row:pt-0.5'

export const CONTROL_CLASS =
  'text-ink-500 inline-flex h-8 min-w-[2rem] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg border px-2 text-xs font-medium tabular-nums'
export const ACTION_CLASS =
  'border-transparent hover:bg-primary-100 hover:text-primary-700 focus-visible:ring-primary-500 transition-colors focus-visible:ring-2'

/** Traded, traders, the heart and the way to the market, as on a game card. */
export function SessionControls(props: {
  volume: number
  traders: number
  market: RaceMarketRef | undefined
  title: string
  like?: MarketLike
  /** Expand to the featured header for the selected session only. */
  featured?: boolean
}) {
  const { volume, traders, market, title, like } = props
  return (
    <div
      role="group"
      aria-label="Session activity and actions"
      className="flex shrink-0 items-center gap-1"
    >
      <FixtureActivity
        volume={volume}
        traders={traders}
        featured={!!props.featured}
      />
      {like && (
        <LikeButton like={like} title={title} className="relative z-[1]" />
      )}
      {market && (
        <Link
          href={marketPath(market)}
          aria-label={`Open ${title}`}
          title="Market page"
          className={clsx(
            CONTROL_CLASS,
            ACTION_CLASS,
            'w-8 !px-0',
            props.featured && 'after:absolute after:inset-0'
          )}
        >
          <ChevronRightIcon className="h-4 w-4" aria-hidden />
        </Link>
      )}
    </div>
  )
}

/** A game card's heart, for a session's markets. */
function LikeButton(props: {
  like: MarketLike
  title: string
  className?: string
}) {
  const { like, title, className } = props
  const Icon = like.liked ? HeartIcon : OutlineHeartIcon
  return (
    <button
      type="button"
      onClick={like.toggle}
      disabled={like.disabled}
      aria-pressed={like.liked}
      aria-label={`${like.liked ? 'Unlike' : 'Like'} ${title}`}
      title={like.liked ? 'Unlike' : 'Like'}
      className={clsx(
        CONTROL_CLASS,
        ACTION_CLASS,
        'w-8 !px-0 disabled:opacity-50',
        like.liked && '!text-primary-600',
        className
      )}
    >
      <Icon className="h-4 w-4" aria-hidden />
    </button>
  )
}

/** When a session is: its start (and how soon), in progress, or over. */
function SessionWhen(props: {
  event: RaceSessionEvent
  className?: string
  /** The start under the status, not beside it: a compact row's. */
  stacked?: boolean
}) {
  const { event, className, stacked } = props
  const time = formatJustTime(event.startTime).replace(':00', '')
  const primary: ReactNode =
    event.status === 'live' ? (
      <span className="whitespace-nowrap text-[11px] font-semibold text-red-600">
        In progress
      </span>
    ) : event.status === 'finished' ? (
      <span className="text-ink-600 text-xs font-semibold">
        {event.session.markets.every((m) => m.isResolved)
          ? 'Final'
          : 'Awaiting result'}
      </span>
    ) : (
      <span className="text-ink-900 text-sm font-medium tabular-nums">
        {time}
      </span>
    )
  // The day is in the feed's day heading.
  const secondary =
    event.status === 'live'
      ? `Started ${time}`
      : event.status === 'finished'
      ? null
      : startsSoon(event.startTime)
  return (
    <div
      className={clsx(
        'flex min-w-0',
        stacked
          ? 'flex-col items-start leading-tight'
          : 'items-baseline gap-x-2',
        className
      )}
    >
      {primary}
      {secondary && (
        <div className="text-ink-500 whitespace-nowrap text-xs tabular-nums">
          {secondary}
        </div>
      )}
    </div>
  )
}

/**
 * One of a market's favourites as a game card's team: the driver's code in
 * the team colour, the name, and the price to bet on.
 */
function DriverLine(props: {
  market: RaceMarketRef
  leader: RaceMarketRef['leaders'][number]
  onBet?: (answerId: string) => void
}) {
  const { market, leader, onBet } = props
  const pct = Math.round(leader.prob * 100)
  // "Other" is nobody in particular: no team colour, no code.
  const color = leader.other ? null : leader.color
  return (
    <Row className="relative min-w-0 items-center gap-2">
      <span
        aria-hidden
        className={clsx(
          'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[10px] font-bold',
          !color && 'bg-ink-100 text-ink-600'
        )}
        style={
          color
            ? { backgroundColor: color, color: readableTextColor(color) }
            : undefined
        }
      >
        {!leader.other && driverCode(leader.name)}
      </span>
      <span
        className={clsx(
          'min-w-0 flex-1 truncate text-sm',
          leader.won
            ? 'text-ink-1000 font-semibold'
            : 'text-ink-900 font-medium'
        )}
      >
        <span className="sm:hidden">{leader.shortName ?? leader.name}</span>
        <span className="hidden sm:inline">{leader.name}</span>
      </span>
      {!onBet ? (
        <span className="text-ink-500 w-16 text-right text-xs tabular-nums sm:w-20">
          {leader.won ? (
            <span className="font-semibold text-teal-700">✓ Won</span>
          ) : (
            `${pct}%`
          )}
        </span>
      ) : (
        <PriceChip
          stretch
          prob={leader.prob}
          onClick={() => onBet(leader.answerId)}
          label={`Bet on ${leader.name}, ${market.label.toLowerCase()}`}
        />
      )}
    </Row>
  )
}

/**
 * A favourite in a compact list row, as a team is there: the driver's code in
 * the team colour, the short name as there's room for it, and the price.
 */
function DriverCell(props: {
  market: RaceMarketRef
  leader: RaceMarketRef['leaders'][number]
  onBet?: (answerId: string) => void
}) {
  const { market, leader, onBet } = props
  const color = leader.other ? null : leader.color
  return (
    <div className="@container/cell relative flex min-w-0 items-center gap-2">
      <span
        aria-hidden
        className={clsx(
          'flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[9px] font-bold',
          !color && 'bg-ink-100 text-ink-600'
        )}
        style={
          color
            ? { backgroundColor: color, color: readableTextColor(color) }
            : undefined
        }
      >
        {!leader.other && driverCode(leader.name)}
      </span>
      {/* No room to show the name: still read it out. */}
      <span className="@[8.5rem]/cell:hidden sr-only">{leader.name}</span>
      <span
        className={clsx(
          '@[8.5rem]/cell:inline hidden min-w-0 flex-1 truncate text-sm',
          leader.won
            ? 'text-ink-1000 font-semibold'
            : 'text-ink-900 font-medium'
        )}
      >
        {leader.shortName ?? leader.name}
      </span>
      {!onBet ? (
        <span className="text-ink-500 ml-auto w-12 shrink-0 text-right text-xs tabular-nums">
          {leader.won ? (
            <span className="font-semibold text-teal-700">✓ Won</span>
          ) : (
            `${Math.round(leader.prob * 100)}%`
          )}
        </span>
      ) : (
        <PriceChip
          stretch
          prob={leader.prob}
          size="sm"
          className="ml-auto"
          onClick={() => onBet(leader.answerId)}
          label={`Bet on ${leader.name}, ${market.label.toLowerCase()}`}
        />
      )}
    </div>
  )
}

/**
 * A market's label and its leading drivers, on a line under a card's drivers:
 * codes rather than names, so three fit. A chip opens a bet.
 */
function MarketLine(props: {
  market: RaceMarketRef
  leaders: RaceMarketRef['leaders']
  onBet?: (answerId: string) => void
}) {
  const { market, leaders, onBet } = props
  return (
    // The chips go under the label together when they don't fit beside it.
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pt-1">
      <Link
        href={marketPath(market)}
        className="text-ink-500 hover:text-primary-700 shrink-0 text-[11px] font-semibold uppercase tracking-wide"
      >
        {market.label}
      </Link>
      <Row className="min-w-0 flex-auto flex-wrap items-center gap-1.5">
        {leaders.map((l) => (
          <button
            key={l.answerId}
            type="button"
            disabled={!onBet}
            onClick={() => onBet?.(l.answerId)}
            aria-label={
              l.won
                ? `${l.name}: won`
                : `${onBet ? 'Bet on ' : ''}${
                    l.name
                  }, ${market.label.toLowerCase()} (${Math.round(
                    l.prob * 100
                  )}%)`
            }
            className={clsx(
              'bg-canvas-50 text-ink-800 hover:bg-primary-100 focus-visible:ring-primary-500 disabled:hover:bg-canvas-50 inline-flex min-h-[28px] max-w-full items-center gap-1 rounded-full px-1.5 py-0.5 text-xs transition-colors focus-visible:ring-2 disabled:cursor-default',
              l.won && 'ring-1 ring-teal-500'
            )}
          >
            <TeamDot color={l.color} />
            <span className="truncate">
              {l.other ? 'Other' : driverCode(l.name)}
            </span>
            <span
              className={clsx(
                'font-semibold tabular-nums',
                l.won ? 'text-teal-700' : 'text-ink-900'
              )}
            >
              {l.won ? '✓' : `${Math.round(l.prob * 100)}%`}
            </span>
          </button>
        ))}
      </Row>
    </div>
  )
}

export function TeamDot(props: { color: string | null }) {
  return (
    <span
      aria-hidden
      className="bg-ink-300 h-2 w-2 shrink-0 rounded-full"
      style={props.color ? { backgroundColor: props.color } : undefined}
    />
  )
}

/** "in 45m" / "in 3h" within the next 12 hours, like a game's kickoff. */
export function startsSoon(startTime: number, now = Date.now()) {
  const diff = startTime - now
  if (diff <= 0 || diff > 12 * 60 * 60 * 1000) return null
  const mins = Math.round(diff / 60_000)
  if (mins < 60) return `in ${mins}m`
  const hours = Math.floor(mins / 60)
  const rem = mins % 60
  return rem >= 15 && hours < 4 ? `in ${hours}h ${rem}m` : `in ${hours}h`
}
