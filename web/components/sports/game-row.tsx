import { isSportsBdlEnabled } from 'common/bdl/rollout'
import {
  ChevronRightIcon,
  HeartIcon,
  PlusIcon,
  UsersIcon,
} from '@heroicons/react/solid'
import { HeartIcon as OutlineHeartIcon } from '@heroicons/react/outline'
import clsx from 'clsx'
import dayjs from 'dayjs'
import Link from 'next/link'
import { ReactNode, useEffect, useId, useRef, useState } from 'react'
import { formatJustTime } from 'client-common/lib/time'
import {
  ScheduleGame,
  ScheduleTeam,
  teamDisplayName,
} from 'common/sports-schedule'
import { gameScoreLabel, scoreboardDetailLines } from 'common/sports-scoreboard'
import { formatFeedPrice } from 'common/sports-price'
import { readableTextColor } from 'common/sports-team-colors'
import { formatMoney, shortFormatNumber } from 'common/util/format'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import {
  canLinkTo,
  createMarketHref,
  GameLinkedMarkets,
  RelatedHost,
} from 'web/components/sports/game-related-markets'
import { canBetOnScheduledGame } from 'common/sports-game-feed'
import { ScoreFreshness } from './score-freshness'
import {
  isOfficialSportsMarket,
  SportsMarketBadge,
} from './sports-market-badge'
import { GameLeagueLink } from './league-link'
import { SportHeroBackground } from './sport-hero-background'
import { getGameDisplayTeams } from './game-feed-utils'
import {
  backsOutcome,
  GameStake,
  hasOutcomeStake,
  OutcomeStake,
  profitLabel,
} from './game-positions'
import {
  Flag,
  MatchOutcome,
  SportsMatch,
} from 'web/components/sports/sports-match-card'
import {
  SportsThreeWayBetDialog,
  SportsVersusBetDialog,
} from 'web/components/sports/sports-bet-panel'
import { useUser } from 'web/hooks/use-user'
import { firebaseLogin } from 'web/lib/firebase/users'
import { track } from 'web/lib/service/analytics'

function gamePath(game: ScheduleGame) {
  return `/${game.creatorUsername}/${game.slug}`
}

/** "in 45m" / "in 3h" for games starting within the next 12 hours. */
function startsSoonLabel(startTime: number, now = Date.now()) {
  const diff = startTime - now
  if (diff <= 0 || diff > 12 * 60 * 60 * 1000) return null
  const mins = Math.round(diff / 60_000)
  if (mins < 60) return `in ${mins}m`
  const hours = Math.floor(mins / 60)
  const rem = mins % 60
  return rem >= 15 && hours < 4 ? `in ${hours}h ${rem}m` : `in ${hours}h`
}

export function toSportsMatch(g: ScheduleGame): SportsMatch {
  return {
    id: g.id,
    question: g.question,
    teamA: {
      name: g.home.name,
      flag: g.home.flag,
      prob: Math.round(g.home.prob * 100),
    },
    teamB: {
      name: g.away.name,
      flag: g.away.flag,
      prob: Math.round(g.away.prob * 100),
    },
    draw: { prob: Math.round((g.draw?.prob ?? 0) * 100) },
    hasDraw: !!g.draw,
    closeTime: formatJustTime(g.startTime),
    closeDateLabel: dayjs(g.startTime).format('MMM D'),
    closeTimeMs: g.startTime,
    resolutionTime: g.resolutionTime,
    volume: shortFormatNumber(g.volume),
    status: g.isResolved ? 'resolved' : 'upcoming',
    marketUrl: gamePath(g),
    contractId: g.id,
    teamAAnswerId: g.home.answerId,
    teamBAnswerId: g.away.answerId,
    drawAnswerId: g.draw?.answerId,
    ...(g.draw?.label && { drawLabel: g.draw.label }),
    liveScore: g.liveScore
      ? {
          home: g.liveScore.home,
          away: g.liveScore.away,
          minute: g.liveScore.minute,
          updatedTime: g.scoreUpdatedTime,
        }
      : undefined,
  }
}

/** Anchor for a game's card on its sport page. */
const gameAnchor = (game: Pick<ScheduleGame, 'id'>) => `game-${game.id}`

type GameRowProps = {
  game: ScheduleGame
  variant?: 'card' | 'featured' | 'compact'
  /** The wide scoreboard beside the manual fixture picker. */
  spotlight?: boolean
  showLeague?: boolean
  className?: string
  liked?: boolean
  likeDisabled?: boolean
  onToggleLike?: () => void
  /** The signed-in account's stake on this game, marked to its live prices. */
  stake?: GameStake
  /** Called when a bet dialog closes, so the caller can re-read positions. */
  onPositionsChange?: () => void
  /**
   * Featured only: stretch to the height it's given, the scoreboard centred
   * and the props at the bottom (the spotlight sizes its heroes to the
   * tallest).
   */
  fill?: boolean
  /**
   * Compact only: one row of a list that draws the borders between rows, so
   * the row draws none of its own.
   */
  grouped?: boolean
}

/**
 * One game: when it starts (or the live score), the two teams with their
 * prices as the bet buttons, and the draw for soccer.
 * A board tile, a row of the compact list, or the featured scoreboard.
 */
export function GameRow(props: GameRowProps) {
  return props.variant === 'compact' ? (
    <GameListRow {...props} />
  ) : (
    <GameCard {...props} />
  )
}

/** The live or final score, once both sides have one. */
function gameScore(game: ScheduleGame) {
  return (
    game.finalScore ??
    (game.liveScore &&
    game.liveScore.home != null &&
    game.liveScore.away != null
      ? { home: game.liveScore.home, away: game.liveScore.away }
      : null)
  )
}

const canBetOnGame = (game: ScheduleGame) =>
  isSportsBdlEnabled()
    ? canBetOnScheduledGame(game, Date.now())
    : game.status !== 'finished'

/**
 * Opening a game's bet dialog on an outcome (sign-in first when signed out),
 * and the dialog itself. Render the dialog outside anything clickable: clicks
 * in a portal still bubble up the React tree.
 */
function useGameBet(
  game: ScheduleGame,
  location: string,
  onPositionsChange?: () => void
) {
  const [betOutcome, setBetOutcome] = useState<MatchOutcome | null>(null)
  const user = useUser()
  const onBet = (outcome: MatchOutcome) => {
    if (!user) {
      firebaseLogin()
      return
    }
    track('bet intent', { location, outcome })
    setBetOutcome(outcome)
  }
  const closeDialog = () => {
    setBetOutcome(null)
    onPositionsChange?.()
  }
  const dialog =
    betOutcome &&
    (game.draw ? (
      <SportsThreeWayBetDialog
        match={toSportsMatch(game)}
        initialOutcome={betOutcome}
        onClose={closeDialog}
      />
    ) : (
      <SportsVersusBetDialog
        contractId={game.id}
        initialAnswerId={
          betOutcome === 'teamB' ? game.away.answerId : game.home.answerId
        }
        onClose={closeDialog}
      />
    ))
  return { onBet, dialog }
}

function GameCard(props: GameRowProps) {
  const {
    game,
    variant = 'card',
    spotlight = false,
    showLeague,
    className,
    liked,
    likeDisabled,
    onToggleLike,
    stake,
    onPositionsChange,
    fill = false,
  } = props
  const { onBet, dialog } = useGameBet(
    game,
    `sports ${variant}`,
    onPositionsChange
  )
  const stakeOn = (answerId: string | undefined) =>
    answerId ? stake?.byAnswer[answerId] : undefined
  const LikeIcon = liked ? HeartIcon : OutlineHeartIcon

  const live = game.status === 'live'
  const finished = game.status === 'finished'
  const canBet = canBetOnGame(game)
  const score = gameScore(game)

  const drawWon = !!game.draw && game.winnerAnswerId === game.draw.answerId
  const displayTeams = getGameDisplayTeams(game)
  const drawLabel = game.draw?.label ?? 'Draw'
  const matchupLabel = game.draw
    ? `${game.home.name} vs ${game.away.name}`
    : `${game.away.name} at ${game.home.name}`

  const gameControlClassName =
    'text-ink-500 inline-flex h-8 min-w-[2rem] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg border px-2 text-xs font-medium tabular-nums'
  const gameActionClassName =
    'border-transparent hover:bg-primary-100 hover:text-primary-700 focus-visible:ring-primary-500 transition-colors focus-visible:ring-2'
  const likeButton = onToggleLike && (
    <button
      type="button"
      onClick={onToggleLike}
      disabled={likeDisabled}
      aria-pressed={!!liked}
      aria-label={`${liked ? 'Unlike' : 'Like'} ${matchupLabel}`}
      title={liked ? 'Unlike' : 'Like'}
      className={clsx(
        gameControlClassName,
        gameActionClassName,
        'w-8 !px-0 disabled:opacity-50',
        liked && '!text-primary-600'
      )}
    >
      <LikeIcon className="h-4 w-4" aria-hidden />
    </button>
  )
  const gameLink = (
    <Link
      href={gamePath(game)}
      aria-label={`Open ${matchupLabel} game page`}
      title="Game page"
      className={clsx(
        gameControlClassName,
        gameActionClassName,
        spotlight ? '!text-primary-700' : 'w-8 !px-0'
      )}
    >
      {spotlight && 'Open game'}
      <ChevronRightIcon className="h-4 w-4" aria-hidden />
    </Link>
  )
  const gameControls = (
    <div
      role="group"
      aria-label="Game activity and actions"
      className="flex shrink-0 items-center gap-1"
    >
      <span
        className={clsx(gameControlClassName, 'border-transparent')}
        title={`Ṁ${shortFormatNumber(game.volume)} traded`}
      >
        Ṁ{shortFormatNumber(game.volume)}
        <span className="sr-only">traded</span>
      </span>
      <span
        className={clsx(
          gameControlClassName,
          'border-transparent',
          // A narrow tile keeps its header to one line.
          variant === 'card' && '@[22rem]/tile:inline-flex hidden'
        )}
        title={`${game.uniqueBettorCount} traders`}
      >
        <UsersIcon className="h-4 w-4" aria-hidden />
        {shortFormatNumber(game.uniqueBettorCount)}
        <span className="sr-only">traders</span>
      </span>
      {likeButton}
      {gameLink}
    </div>
  )

  const [firstTeam, secondTeam] = displayTeams.map(
    ({ team, side, outcome }) => (
      <TeamLine
        key={team.answerId}
        team={team}
        score={score?.[side] ?? null}
        won={game.winnerAnswerId === team.answerId}
        lost={
          finished && game.isResolved && game.winnerAnswerId !== team.answerId
        }
        live={live}
        finished={finished}
        canBet={canBet}
        onBet={() => onBet(outcome)}
        stake={stakeOn(team.answerId)}
        strip={!!game.draw}
      />
    )
  )
  // Home, Draw, away: the order of the three-way ticket's picker. A tile
  // 30rem wide puts them side by side, names over prices; a two-way tile
  // 40rem wide puts its teams side by side.
  const teams = (
    <div
      className={clsx(
        'grid min-w-0 gap-1.5 sm:gap-1',
        game.draw
          ? '@[30rem]/tile:grid-cols-3 @[30rem]/tile:items-end @[30rem]/tile:gap-3'
          : '@[40rem]/tile:grid-cols-2 @[40rem]/tile:gap-x-6'
      )}
    >
      {firstTeam}
      {game.draw && (
        <Row className={clsx('items-center gap-2 pl-10', STRIP.cell)}>
          <Col
            className={clsx(
              'min-w-0 flex-1 gap-0.5',
              STRIP.line,
              '@[30rem]/tile:items-center'
            )}
          >
            <span
              className={clsx(
                'text-xs',
                drawWon ? 'text-ink-900 font-semibold' : 'text-ink-500'
              )}
            >
              {drawLabel}
              {drawWon && ' ✓'}
            </span>
            <StakeLine stake={stakeOn(game.draw.answerId)} />
          </Col>
          <PriceChip
            prob={game.draw.prob}
            muted
            disabled={!canBet}
            held={backsOutcome(stakeOn(game.draw.answerId))}
            onClick={(e) => {
              e.stopPropagation()
              onBet('draw')
            }}
            label={`Bet on ${drawLabel}`}
            className={STRIP.chip}
          />
        </Row>
      )}
      {secondTeam}
    </div>
  )

  if (variant === 'featured') {
    const details = isSportsBdlEnabled() ? scoreboardDetailLines(game) : []
    return (
      <section
        id={gameAnchor(game)}
        className={clsx(
          'scroll-mt-32 overflow-hidden rounded-2xl border',
          spotlight
            ? 'border-ink-200 bg-canvas-0'
            : 'border-primary-200 bg-primary-50',
          fill && 'flex flex-1 flex-col',
          className
        )}
      >
        <GameLinkedMarkets
          game={game}
          fill={fill}
          matchup={
            <div
              className={clsx(
                'relative isolate flex min-w-0 flex-col overflow-hidden',
                fill && 'flex-1'
              )}
            >
              {spotlight ? (
                <MatchBackground
                  left={displayTeams[0].team}
                  right={displayTeams[1].team}
                />
              ) : (
                <SportHeroBackground sport={game.sport} scoreboard />
              )}
              <div className="flex items-center gap-2 px-4 py-2 sm:px-5">
                <div className="@container flex min-w-[1rem] flex-1 items-center gap-2">
                  <SportsMarketBadge market={game} />
                  {spotlight ? (
                    <GameLeagueLink game={game} className="text-sm" />
                  ) : (
                    <span className="text-primary-700 @[5rem]:not-sr-only sr-only whitespace-nowrap text-[10px] font-bold uppercase tracking-wide">
                      Featured
                    </span>
                  )}
                </div>
                {gameControls}
              </div>
              <div
                className={clsx(
                  '@container/scoreboard mx-auto my-auto w-full px-4 pb-5 sm:px-5',
                  spotlight ? 'max-w-xl pt-1' : 'max-w-md pt-3'
                )}
              >
                <div
                  className={clsx(
                    'mb-4 flex flex-wrap items-center justify-center gap-x-2 gap-y-1',
                    spotlight ? 'text-ink-700 text-sm' : 'text-ink-500 text-xs'
                  )}
                >
                  <span className="flex items-baseline gap-1.5">
                    {!spotlight && (
                      <GameLeagueLink game={game} className="text-sm" />
                    )}
                    {!spotlight && <span aria-hidden>·</span>}
                    {dayjs(game.startTime).format('ddd, MMM D')}
                  </span>
                  <GameWhen game={game} />
                </div>
                {details.length > 0 && (
                  <ul className="text-ink-600 mb-3 flex flex-wrap justify-center gap-x-3 gap-y-1 text-xs tabular-nums">
                    {details.map((detail) => (
                      <li key={detail}>{detail}</li>
                    ))}
                  </ul>
                )}
                <div className="grid grid-cols-2 items-center gap-x-6 gap-y-2 text-center">
                  {displayTeams.map(({ team }, index) => (
                    <div
                      key={team.answerId}
                      className={clsx(
                        'row-start-1 justify-self-center',
                        index === 0 ? 'col-start-1' : 'col-start-2'
                      )}
                    >
                      <TeamBadge team={team} featured />
                    </div>
                  ))}
                  <div className="col-span-2 col-start-1 row-start-1 justify-self-center">
                    {score ? (
                      <span
                        className={clsx(
                          'text-ink-1000 @[22rem]/scoreboard:text-3xl whitespace-nowrap font-bold tabular-nums',
                          score.home >= 100 || score.away >= 100
                            ? '@[18rem]/scoreboard:text-2xl text-lg'
                            : 'text-2xl'
                        )}
                        aria-label={displayTeams
                          .map(
                            ({ team, side }) => `${team.name} ${score[side]}`
                          )
                          .join(', ')}
                      >
                        {score[displayTeams[0].side]}
                        <span className="text-ink-400 mx-1.5 font-normal">
                          –
                        </span>
                        {score[displayTeams[1].side]}
                      </span>
                    ) : (
                      <span
                        className={
                          spotlight
                            ? 'border-ink-200 text-ink-600 inline-flex h-14 w-14 items-center justify-center rounded-full border text-sm font-bold uppercase tracking-widest'
                            : 'text-ink-400 text-sm font-medium'
                        }
                      >
                        vs
                      </span>
                    )}
                  </div>
                  {displayTeams.map(({ team }, index) => (
                    <div
                      key={team.answerId}
                      className={clsx(
                        'row-start-2 min-w-0',
                        index === 0 ? 'col-start-1' : 'col-start-2'
                      )}
                    >
                      <h3 className="text-ink-1000 @[18rem]/scoreboard:text-base @[22rem]/scoreboard:text-lg flex min-h-[2.75rem] items-center justify-center text-sm font-bold leading-tight [text-wrap:balance]">
                        {team.name}
                      </h3>
                    </div>
                  ))}
                  {displayTeams.map(({ team, outcome }, index) => {
                    const held = backsOutcome(stakeOn(team.answerId))
                    return (
                      <PriceChip
                        key={team.answerId}
                        prob={team.prob}
                        disabled={!canBet}
                        held={held}
                        label={`Bet on ${team.name}`}
                        onClick={() => onBet(outcome)}
                        className={clsx(
                          'row-start-3 max-w-full justify-self-center shadow-sm',
                          !held &&
                            '!bg-canvas-0 hover:!bg-teal-500 hover:!text-white',
                          game.draw
                            ? '@[22rem]/scoreboard:!w-24 !w-20'
                            : '!w-24',
                          spotlight &&
                            '@[28rem]/scoreboard:!w-36 ring-ink-900/5 ring-1',
                          index === 0 ? 'col-start-1' : 'col-start-2'
                        )}
                      />
                    )
                  })}
                  {game.draw && (
                    <button
                      type="button"
                      disabled={!canBet}
                      onClick={() => onBet('draw')}
                      aria-label={`Bet on ${drawLabel} (${formatFeedPrice(
                        game.draw.prob
                      )})${
                        backsOutcome(stakeOn(game.draw.answerId))
                          ? ', your pick'
                          : ''
                      }`}
                      className={clsx(
                        'focus-visible:ring-primary-500 col-span-2 col-start-1 row-start-3 min-h-[40px] justify-self-center rounded-lg px-2 text-xs font-semibold text-teal-700 hover:bg-teal-500/20 focus-visible:ring-2 disabled:opacity-60',
                        backsOutcome(stakeOn(game.draw.answerId)) &&
                          '!bg-teal-500 !text-white hover:!bg-teal-600'
                      )}
                    >
                      {drawLabel}
                      <br />
                      {formatFeedPrice(game.draw.prob)}
                    </button>
                  )}
                  {displayTeams.map(({ team }, index) => (
                    <StakeLine
                      key={team.answerId}
                      stake={stakeOn(team.answerId)}
                      className={clsx(
                        'row-start-4 justify-center',
                        index === 0 ? 'col-start-1' : 'col-start-2'
                      )}
                    />
                  ))}
                  {game.draw && (
                    <StakeLine
                      stake={stakeOn(game.draw.answerId)}
                      className="col-span-2 col-start-1 row-start-5 justify-center"
                    />
                  )}
                </div>
                {stake && (
                  <PositionSummary
                    stake={stake}
                    href={gamePath(game)}
                    className="border-primary-200 mt-4 border-t pt-2"
                  />
                )}
              </div>
            </div>
          }
        />
        {dialog}
      </section>
    )
  }

  return (
    <div
      id={gameAnchor(game)}
      className={clsx(
        // A board tile: as tall as its row, the props at the bottom.
        '@container/tile bg-canvas-0 border-ink-200 hover:border-primary-300 flex min-w-0 scroll-mt-32 flex-col overflow-hidden rounded-xl border transition-colors',
        className
      )}
    >
      <Row className="min-h-[2.5rem] flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <GameWhen game={game} />
          {showLeague && <GameLeagueLink game={game} className="text-sm" />}
          <SportsMarketBadge market={game} />
        </div>
        {gameControls}
      </Row>
      <div className="px-3 pb-2.5">{teams}</div>
      {stake && (
        <PositionSummary
          stake={stake}
          href={gamePath(game)}
          className="border-ink-100 border-t px-3 py-1.5"
        />
      )}
      <div className="mt-auto">
        <GameLinkedMarkets game={game} />
      </div>
      {dialog}
    </div>
  )
}

/**
 * A three-way tile's outcome from 30rem wide: badge, name and score on a
 * line (as tall as a badge, so the three lines match) over a full-width
 * price, the three side by side.
 */
const STRIP = {
  cell: '@[30rem]/tile:flex-col @[30rem]/tile:items-stretch @[30rem]/tile:gap-1 @[30rem]/tile:pl-0',
  line: '@[30rem]/tile:min-h-[2rem] @[30rem]/tile:justify-center',
  chip: '@[30rem]/tile:!w-full',
}

/**
 * When a game is: the kickoff time (and how soon), "In progress" with the score age, or
 * the final, displayed inline in a card header.
 */
function GameWhen(props: {
  game: ScheduleGame
  className?: string
  /** The score's age (or the start) under the status, not beside it. */
  stacked?: boolean
}) {
  const { game, className, stacked } = props
  const live = game.status === 'live'
  // A live feed (score / clock) is only available for some leagues; without
  // it the game says "In progress" rather than pretending to have a clock.
  const hasFeed = live && !!game.liveScore
  const finished = game.status === 'finished'
  const time = formatJustTime(game.startTime).replace(':00', '')

  let primary: ReactNode
  let secondary: ReactNode
  const observed =
    isSportsBdlEnabled() &&
    (game.gameState ||
      game.period != null ||
      game.clock ||
      game.liveScore?.minute)
      ? gameScoreLabel(game, (at) => dayjs(at).format('MMM D'))
      : null
  if (observed) {
    primary = (
      <span
        className="text-ink-900 text-xs font-semibold"
        title={
          game.gameState === 'settling'
            ? 'The result is checked before payout.'
            : undefined
        }
      >
        {observed}
      </span>
    )
    const heldScore =
      (game.gameState === 'suspended' || game.gameState === 'settling') &&
      (game.liveScore != null || game.finalScore != null)
    secondary = (hasFeed || heldScore) && (
      <ScoreFreshness updatedTime={game.scoreUpdatedTime} />
    )
  } else if (hasFeed) {
    primary = (
      <Row className="items-center gap-1 whitespace-nowrap text-[11px] font-semibold text-red-600">
        In progress
      </Row>
    )
    secondary = <ScoreFreshness updatedTime={game.scoreUpdatedTime} />
  } else if (live) {
    primary = (
      <span className="whitespace-nowrap text-[11px] font-semibold text-red-600">
        In progress
      </span>
    )
    secondary = `Started ${time}`
  } else if (finished) {
    primary = (
      <span className="text-ink-600 text-xs font-semibold">
        {game.isResolved ? 'Final' : 'Awaiting result'}
      </span>
    )
    secondary = dayjs(game.startTime).format('ddd')
  } else {
    primary = (
      <span className="text-ink-900 text-sm font-medium tabular-nums">
        {!game.kickoffKnown && (
          <span className="text-ink-400 mr-1 text-[10px] font-normal uppercase tracking-wide">
            Closes
          </span>
        )}
        {time}
      </span>
    )
    // The day is in the feed's day heading.
    secondary = startsSoonLabel(game.startTime)
  }

  return (
    <div
      className={clsx(
        'flex min-w-0',
        stacked
          ? 'flex-col items-start leading-tight'
          : 'flex-row items-baseline gap-2',
        className
      )}
    >
      {primary}
      {secondary && (
        <div className="text-ink-500 text-xs tabular-nums">{secondary}</div>
      )}
    </div>
  )
}

function TeamLine(props: {
  team: ScheduleTeam
  score: number | null
  won: boolean
  lost: boolean
  live: boolean
  finished: boolean
  canBet: boolean
  onBet: () => void
  stake?: OutcomeStake
  /** A three-way tile's: names over prices once the tile is 30rem wide. */
  strip?: boolean
}) {
  const { team, score, won, lost, live, finished, canBet, onBet, stake } = props
  const strip = props.strip ?? false
  return (
    <Row
      className={clsx(
        '@container/cell min-w-0 items-center gap-2',
        strip && STRIP.cell
      )}
    >
      <Row
        className={clsx(
          'min-w-0 flex-1 items-center gap-2',
          strip && STRIP.line
        )}
      >
        <TeamBadge team={team} />
        <Col
          className={clsx(
            'min-w-0 flex-1 gap-0.5',
            strip && '@[30rem]/tile:flex-initial'
          )}
        >
          <span
            className={clsx(
              'truncate text-sm',
              won ? 'text-ink-1000 font-semibold' : 'text-ink-900 font-medium',
              lost && 'text-ink-500 line-through decoration-transparent'
            )}
          >
            {/* The full name where the line has room for it. */}
            <span className="@[18rem]/cell:hidden">{mobileTeamName(team)}</span>
            <span className="@[18rem]/cell:inline hidden">{team.name}</span>
          </span>
          <StakeLine stake={stake} />
        </Col>
        {won && (
          <span className="text-ink-600 shrink-0 text-xs" aria-label="winner">
            ✓
          </span>
        )}
        {score != null && (
          <span
            className={clsx(
              'w-6 shrink-0 text-right text-sm font-semibold tabular-nums',
              live ? 'text-red-600' : won ? 'text-ink-1000' : 'text-ink-500'
            )}
          >
            {score}
          </span>
        )}
      </Row>
      {finished ? (
        <span
          className={clsx(
            'text-ink-500 w-14 text-right text-xs tabular-nums sm:w-16',
            strip && clsx(STRIP.chip, '@[30rem]/tile:text-center')
          )}
        >
          {formatFeedPrice(team.prob)}
        </span>
      ) : (
        <PriceChip
          prob={team.prob}
          disabled={!canBet}
          held={backsOutcome(stake)}
          onClick={(e) => {
            e.stopPropagation()
            onBet()
          }}
          label={`Bet on ${team.name}`}
          className={strip ? STRIP.chip : undefined}
        />
      )}
    </Row>
  )
}

/**
 * A game as a row of the compact list. From 52rem wide it's one line: when,
 * the outcomes, and what's traded. Narrower it's two: when and the actions,
 * then the outcomes. The outcomes read "A 55% 2 | Draw 20% | 1 25% B": the
 * scores innermost, then the prices, the names outside them.
 */
function GameListRow(props: GameRowProps) {
  const {
    game,
    showLeague,
    className,
    liked,
    likeDisabled,
    onToggleLike,
    stake,
    onPositionsChange,
    grouped,
  } = props
  const { onBet, dialog } = useGameBet(
    game,
    'sports compact',
    onPositionsChange
  )
  const [propsOpen, setPropsOpen] = useState(false)
  const live = game.status === 'live'
  const finished = game.status === 'finished'
  const canBet = canBetOnGame(game)
  const score = gameScore(game)
  const [first, second] = getGameDisplayTeams(game)
  const matchupLabel = game.draw
    ? `${game.home.name} vs ${game.away.name}`
    : `${game.away.name} at ${game.home.name}`
  const trayId = useId()
  const held = (answerId: string) => backsOutcome(stake?.byAnswer[answerId])
  const outcomeCell = (
    { team, side, outcome }: typeof first,
    mirror = false
  ) => (
    <ListOutcome
      key={team.answerId}
      team={team}
      score={score?.[side] ?? null}
      won={game.winnerAnswerId === team.answerId}
      lost={
        finished && game.isResolved && game.winnerAnswerId !== team.answerId
      }
      live={live}
      finished={finished}
      canBet={canBet}
      held={held(team.answerId)}
      onBet={() => onBet(outcome)}
      mirror={mirror}
    />
  )
  const draw = game.draw
  const drawLabel = draw?.label ?? 'Draw'
  const drawWon = !!draw && game.winnerAnswerId === draw.answerId

  return (
    <section
      id={gameAnchor(game)}
      className={clsx(
        '@container/row scroll-mt-32',
        !grouped && 'bg-canvas-0 border-ink-200 rounded-xl border',
        className
      )}
    >
      <div className={LIST_ROW.grid}>
        <div className={LIST_ROW.meta}>
          <GameWhen game={game} stacked className={LIST_ROW.when} />
          {/* The league in a title's letters says it's official, as a
              market's title does; only a community game needs a badge. */}
          {(showLeague || !isOfficialSportsMarket(game)) && (
            <span className={LIST_ROW.league}>
              {showLeague && <GameLeagueLink game={game} className="text-sm" />}
              {!isOfficialSportsMarket(game) && (
                <SportsMarketBadge market={game} />
              )}
            </span>
          )}
        </div>
        {/* Name, price, score | Draw | score, price, name. */}
        <div
          className={clsx(
            LIST_ROW.body,
            'grid items-center gap-x-2',
            draw
              ? 'grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]'
              : 'grid-cols-2'
          )}
        >
          {outcomeCell(first)}
          {draw &&
            (finished ? (
              <span
                className={clsx(
                  'whitespace-nowrap text-center text-xs tabular-nums',
                  drawWon ? 'text-ink-1000 font-semibold' : 'text-ink-500'
                )}
              >
                <span className="@[36rem]/row:inline hidden">
                  {drawLabel}
                  {drawWon && ' ✓'}{' '}
                </span>
                <span className="@[36rem]/row:hidden sr-only">{drawLabel}</span>
                {formatFeedPrice(draw.prob)}
              </span>
            ) : (
              <PriceChip
                prob={draw.prob}
                muted
                size="sm"
                disabled={!canBet}
                held={held(draw.answerId)}
                onClick={() => onBet('draw')}
                label={`Bet on ${drawLabel}`}
                prefix={drawLabel}
                className="@[36rem]/row:w-auto @[36rem]/row:min-w-[4.75rem] @[36rem]/row:px-2"
              />
            ))}
          {outcomeCell(second, true)}
        </div>
        <div
          role="group"
          aria-label="Game activity and actions"
          className={LIST_ROW.actions}
        >
          <span className={LIST_ROW.slot}>
            <ListPropsToggle
              count={game.related.length}
              open={propsOpen}
              onToggle={() => setPropsOpen((open) => !open)}
              label={matchupLabel}
              trayId={trayId}
              host={game}
            />
          </span>
          <span className={LIST_ROW.slot}>
            {onToggleLike && (
              <button
                type="button"
                onClick={onToggleLike}
                disabled={likeDisabled}
                aria-pressed={!!liked}
                aria-label={`${liked ? 'Unlike' : 'Like'} ${matchupLabel}`}
                title={liked ? 'Unlike' : 'Like'}
                className={clsx(
                  LIST_CONTROL_CLASS,
                  'w-8 disabled:opacity-50',
                  liked && '!text-primary-600'
                )}
              >
                {liked ? (
                  <HeartIcon className="h-4 w-4" aria-hidden />
                ) : (
                  <OutlineHeartIcon className="h-4 w-4" aria-hidden />
                )}
              </button>
            )}
          </span>
          <span className={LIST_ROW.volumeSlot}>
            <Link
              href={gamePath(game)}
              aria-label={`Open ${matchupLabel}, Ṁ${shortFormatNumber(
                game.volume
              )} traded`}
              title={`Ṁ${shortFormatNumber(game.volume)} traded`}
              className={clsx(LIST_CONTROL_CLASS, LIST_ROW.volume)}
            >
              <span className={LIST_ROW.volumeAmount}>
                Ṁ{shortFormatNumber(game.volume)}
              </span>
              <ChevronRightIcon className="h-4 w-4" aria-hidden />
            </Link>
          </span>
        </div>
      </div>
      {stake && (
        <div className="border-ink-100 flex flex-col gap-0.5 border-t px-3 py-1.5">
          <ListStakes
            stake={stake}
            outcomes={[
              { id: first.team.answerId, label: mobileTeamName(first.team) },
              ...(draw ? [{ id: draw.answerId, label: drawLabel }] : []),
              { id: second.team.answerId, label: mobileTeamName(second.team) },
            ]}
          />
          <PositionSummary stake={stake} href={gamePath(game)} />
        </div>
      )}
      {propsOpen && (
        <ListPropsTray
          id={trayId}
          host={game}
          onClose={() => setPropsOpen(false)}
        />
      )}
      {dialog}
    </section>
  )
}

/**
 * In a list row, what the account is paid and its open orders on each
 * outcome, named, since the row has no room under each one.
 */
function ListStakes(props: {
  stake: GameStake
  outcomes: { id: string; label: string }[]
}) {
  const { stake, outcomes } = props
  const held = outcomes.filter(({ id }) => {
    const outcome = stake.byAnswer[id]
    return !!outcome && hasOutcomeStake(outcome)
  })
  if (held.length === 0) return null
  return (
    <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-0.5">
      {held.map(({ id, label }) => (
        <div key={id} className="flex min-w-0 items-center gap-1.5">
          <span className="text-ink-700 text-[11px] font-semibold">
            {label}
          </span>
          <StakeLine stake={stake.byAnswer[id]} />
        </div>
      ))}
    </div>
  )
}

/**
 * A list row's way to the markets on it: "+n" opens them under the row. With
 * none yet it's a plus that goes straight to making one for `host`, while
 * `host` is open.
 */
export function ListPropsToggle(props: {
  count: number
  open: boolean
  onToggle: () => void
  /** What the markets are about, for screen readers. */
  label: string
  trayId: string
  /** What a new market links to. */
  host: RelatedHost
}) {
  const { count, open, onToggle, label, trayId, host } = props
  if (count === 0)
    // A closed game takes no new linked markets.
    return !canLinkTo(host) ? null : (
      <Link
        href={createMarketHref(host)}
        onClick={() =>
          track('sports create related market', { contractId: host.id })
        }
        aria-label={`Add a market on ${label}`}
        title="Add a market"
        className={clsx(LIST_CONTROL_CLASS, 'min-w-[2rem] px-1.5')}
      >
        <PlusIcon className="h-4 w-4" aria-hidden />
      </Link>
    )
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={trayId}
      aria-label={`Props & more for ${label}, ${count}`}
      title="Props & more"
      onClick={onToggle}
      className={clsx(
        LIST_CONTROL_CLASS,
        'min-w-[2rem] px-1.5',
        open && 'bg-primary-100 text-primary-700'
      )}
    >
      +{count}
    </button>
  )
}

/**
 * The tray under a list row: its linked markets, open. The tray's own header
 * closes the whole tray, so it and the row's toggle never disagree.
 */
export function ListPropsTray(props: {
  id: string
  host: RelatedHost
  label?: string
  onClose: () => void
}) {
  const { id, host, label, onClose } = props
  return (
    <div
      id={id}
      // Clicks (and Enter or Space) on the tray's own Props & more button.
      onClickCapture={(e) => {
        const target = e.target as Element
        if (
          target.closest?.(
            'button[aria-controls][aria-label^="Props & more for"]'
          )
        )
          onClose()
      }}
    >
      <GameLinkedMarkets game={host} label={label} defaultExpanded />
    </div>
  )
}

/**
 * The compact list's row: when, the league, the outcomes and the actions, in
 * columns of the same width on every row from 52rem (so the outcomes share a
 * middle), and two lines below that (when, league and actions, then the
 * outcomes).
 * The meta wrapper holds when and league on the first line, and dissolves
 * into the grid when it's one line. The league's column is as wide as its
 * cell, which is fixed, so it's none where a page leaves the league out.
 * Each action has a slot of its own width, so they line up row to row, a
 * missing one leaving its gap; under 22rem the volume is just its chevron.
 */
export const LIST_ROW = {
  grid: '@[52rem]/row:grid-cols-[6.5rem_auto_minmax(0,1fr)_auto] @[52rem]/row:py-1.5 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-1.5',
  meta: '@[52rem]/row:contents col-start-1 row-start-1 flex min-w-0 items-center gap-x-2.5',
  when: '@[52rem]/row:col-start-1 @[52rem]/row:row-start-1 min-w-[4.25rem]',
  league:
    '@[52rem]/row:col-start-2 @[52rem]/row:row-start-1 @[52rem]/row:w-[6.5rem] flex min-w-0 flex-wrap items-center gap-1.5',
  body: '@[52rem]/row:col-span-1 @[52rem]/row:col-start-3 @[52rem]/row:row-start-1 col-span-2 row-start-2 min-w-0',
  actions:
    '@[52rem]/row:col-start-4 col-start-2 row-start-1 flex shrink-0 items-center justify-end gap-2',
  slot: 'flex w-8 shrink-0 justify-center',
  volumeSlot: '@[22rem]/row:w-[4.5rem] flex w-8 shrink-0 justify-end',
  volume:
    '@[22rem]/row:pl-1.5 @[22rem]/row:pr-0.5 w-full gap-0.5 @[22rem]/row:justify-end',
  volumeAmount: '@[22rem]/row:inline hidden',
}

/**
 * A 32px control's 40px tap area, reaching 4px into the padding around it, so
 * a list row needn't be taller than its price buttons. Keep 8px between two
 * of them so the areas don't overlap.
 */
export const TAP_AREA_CLASS =
  "relative after:absolute after:-inset-1 after:content-['']"

const LIST_CONTROL_CLASS = clsx(
  'text-ink-500 hover:bg-primary-100 hover:text-primary-700 focus-visible:ring-primary-500 inline-flex h-8 shrink-0 items-center justify-center whitespace-nowrap rounded-lg text-xs font-medium tabular-nums transition-colors focus-visible:ring-2',
  TAP_AREA_CLASS
)

/**
 * One side of a list row: the badge, the name as the cell has room for it
 * (full, short, or none), the price to bet on, and the score, packed against
 * the middle of the row. The second side is the mirror image (score, price,
 * name, badge), so the row reads "A 55% 2 | 1 45% B" with the scores together.
 */
function ListOutcome(props: {
  team: ScheduleTeam
  score: number | null
  won: boolean
  lost: boolean
  live: boolean
  finished: boolean
  canBet: boolean
  held: boolean
  onBet: () => void
  /** The row's second side: laid out right to left. */
  mirror?: boolean
}) {
  const { team, score, won, lost, live, finished, canBet, held, onBet } = props
  const mirror = props.mirror ?? false
  return (
    // Too narrow for the badge, price and score on a line (a three-way game
    // on a small phone), the price goes under them. Otherwise the line packs
    // against the middle: flex-end is the left edge of a reversed row. (The
    // wrapper is the container: a container query can't style its own box.)
    <div className="@container/cell min-w-0">
      <div
        className={clsx(
          '@[6.5rem]/cell:flex-nowrap @[6.5rem]/cell:justify-end flex min-w-0 flex-wrap items-center justify-center gap-x-2 gap-y-1',
          mirror && 'flex-row-reverse'
        )}
      >
        <TeamBadge team={team} list />
        <span
          className={clsx(
            'min-w-0 truncate text-sm',
            won
              ? 'text-ink-1000 font-semibold'
              : lost
              ? 'text-ink-500'
              : 'text-ink-900 font-medium'
          )}
        >
          {/* A name only where it fits whole (the badge has the
              abbreviation); none still reads one out. */}
          <span className="@[13.5rem]/cell:hidden sr-only">{team.name}</span>
          <span className="@[13.5rem]/cell:inline @[18rem]/cell:hidden hidden">
            {mobileTeamName(team)}
          </span>
          <span className="@[18rem]/cell:inline hidden">{team.name}</span>
          {won && (
            <span className="text-ink-600 ml-1 text-xs" aria-label="winner">
              ✓
            </span>
          )}
        </span>
        {/* Too narrow for one line, the price goes under the score. */}
        {finished ? (
          <FinishedPrice
            prob={team.prob}
            className={clsx(
              '@[6.5rem]/cell:order-none order-last',
              mirror ? 'text-left' : 'text-right'
            )}
          />
        ) : (
          <PriceChip
            prob={team.prob}
            size="sm"
            disabled={!canBet}
            held={held}
            onClick={onBet}
            label={`Bet on ${team.name}`}
            className="@[6.5rem]/cell:order-none order-last"
          />
        )}
        {score != null && (
          <span
            className={clsx(
              'shrink-0 text-sm font-semibold tabular-nums',
              live ? 'text-scarlet-600' : won ? 'text-ink-1000' : 'text-ink-500'
            )}
          >
            {score}
          </span>
        )}
      </div>
    </div>
  )
}

/** A settled or finished outcome's last price, in place of its bet button. */
function FinishedPrice(props: { prob: number; className?: string }) {
  return (
    <span
      className={clsx(
        'text-ink-500 w-12 shrink-0 text-xs tabular-nums',
        props.className
      )}
    >
      {formatFeedPrice(props.prob)}
    </span>
  )
}

/** Team colors follow the scoreboard order, including three-way markets.
 * Keep colors on decorative layers so text uses the normal theme tokens. */
function MatchBackground({
  left,
  right,
}: {
  left: ScheduleTeam
  right: ScheduleTeam
}) {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
    >
      {[left, right].map((team, i) => (
        <div
          key={team.answerId}
          className={clsx(
            'text-primary-500 absolute inset-y-0 w-1/2 overflow-hidden',
            i ? 'right-0 -scale-x-100' : 'left-0'
          )}
          style={{ color: team.color ?? undefined }}
        >
          <div className="absolute inset-0 bg-gradient-to-r from-current to-transparent opacity-[0.14]" />
          <svg
            viewBox="0 0 360 264"
            preserveAspectRatio="none"
            className="absolute inset-0 h-full w-full opacity-[0.12]"
            fill="none"
            stroke="currentColor"
          >
            <path d="M-5 67H52a65 65 0 0 1 0 130H-5M-5 94H48a38 38 0 0 1 0 76H-5M-5 4C175 14 175 250 -5 260" />
          </svg>
        </div>
      ))}
    </div>
  )
}

function TeamBadge({
  team,
  featured = false,
  small = false,
  list = false,
}: {
  team: ScheduleTeam
  featured?: boolean
  small?: boolean
  /** A compact list row's: between the card's and the small one. */
  list?: boolean
}) {
  const [failed, setFailed] = useState(false)
  // Match the wide spotlight buttons. The standard carousel's content
  // reaches 26rem just before its horizontal padding increases at sm.
  const size = featured
    ? 'h-8 w-8 @[18rem]/scoreboard:h-10 @[18rem]/scoreboard:w-10 @[28rem]/scoreboard:h-14 @[28rem]/scoreboard:w-14'
    : small
    ? 'h-5 w-5'
    : list
    ? 'h-6 w-7'
    : 'h-8 w-8'
  if (team.imageUrl && !failed) {
    return (
      <img
        src={team.imageUrl}
        alt=""
        loading="lazy"
        onError={() => setFailed(true)}
        className={clsx(size, 'flex-shrink-0 rounded-full object-contain')}
      />
    )
  }
  if (team.flag) {
    return (
      <span
        className={clsx(size, 'flex flex-shrink-0 items-center justify-center')}
      >
        <Flag emoji={team.flag} name={team.name} />
      </span>
    )
  }
  const { color } = team
  return (
    <span
      className={clsx(
        size,
        'flex flex-shrink-0 items-center justify-center rounded-lg font-bold',
        featured
          ? '@[28rem]/scoreboard:rounded-2xl @[28rem]/scoreboard:text-sm @[28rem]/scoreboard:shadow-md text-xs'
          : small
          ? 'text-[7px]'
          : list
          ? 'text-[9px]'
          : 'text-[10px]',
        !color && 'bg-ink-100 text-ink-600'
      )}
      style={
        color
          ? { backgroundColor: color, color: readableTextColor(color) }
          : undefined
      }
    >
      {team.shortName
        .slice(0, isSportsBdlEnabled() && team.entrantId ? 4 : 3)
        .toUpperCase()}
    </span>
  )
}

/**
 * The price is the bet button, as on every sportsbook. Filled in when the
 * account is paid if this outcome wins, so a card shows which side you're on.
 */
export function PriceChip(props: {
  prob: number
  onClick: (e: React.MouseEvent) => void
  label: string
  disabled?: boolean
  muted?: boolean
  held?: boolean
  /**
   * A compact list row's: narrower, and 36px tall under a mouse (40px, the
   * tap target, on touch).
   */
  size?: 'sm'
  /**
   * A compact row's draw: its name before the price once the row is 36rem
   * wide (the className widens the chip to match). Narrower, only the label
   * says it.
   */
  prefix?: string
  className?: string
}) {
  const { prob, onClick, label, disabled, muted, held, size, className } = props
  const { prefix } = props
  const price = formatFeedPrice(prob)
  const flash = useProbFlash(Math.round(prob * 100))
  return (
    <button
      type="button"
      aria-label={`${label} (${price})${held ? ', your pick' : ''}`}
      disabled={disabled}
      onClick={onClick}
      className={clsx(
        'focus-visible:ring-primary-500 min-h-[40px] shrink-0 rounded-lg text-center font-bold tabular-nums transition-colors focus-visible:ring-2',
        size === 'sm'
          ? 'w-14 py-1.5 text-sm [@media(pointer:fine)]:min-h-[36px]'
          : 'w-16 py-2 text-base sm:w-20',
        className,
        flash === 'up' && '!bg-teal-500/40 !text-teal-700',
        flash === 'down' && '!bg-scarlet-500/30 !text-scarlet-700',
        // Green, like every Yes button: the chip buys YES on this outcome.
        muted
          ? 'bg-canvas-50 text-ink-600 border-ink-200 border text-xs hover:bg-teal-500/20 hover:text-teal-700'
          : 'bg-teal-500/15 text-teal-700 hover:bg-teal-500 hover:text-white',
        // The price flash wins while it lasts.
        held &&
          !flash &&
          'border-transparent !bg-teal-500 !text-white hover:!bg-teal-600',
        disabled &&
          'hover:bg-teal-500/15 cursor-default opacity-60 hover:text-teal-700'
      )}
    >
      {prefix && (
        <span className="@[36rem]/row:inline mr-1 hidden font-medium">
          {prefix}
        </span>
      )}
      {price}
    </button>
  )
}

/**
 * Under a team (or the draw): what the account is paid if it wins, and any
 * open limit orders on it. Nothing when the account has neither, unless a
 * placeholder is asked for to keep neighbouring cells level.
 */
function StakeLine(props: {
  stake?: OutcomeStake
  placeholder?: boolean
  /** A narrow strip cell: shorter order labels, and text may wrap. */
  compact?: boolean
  className?: string
}) {
  const { stake, placeholder, compact, className } = props
  if (!stake || !hasOutcomeStake(stake)) {
    return placeholder ? (
      <div className={clsx('min-h-[1rem]', className)} aria-hidden />
    ) : null
  }
  const itemClassName = clsx(
    'inline-flex items-center gap-1 tabular-nums',
    compact ? 'min-w-0 text-center' : 'whitespace-nowrap'
  )
  return (
    <div
      className={clsx(
        'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-4',
        className
      )}
    >
      {backsOutcome(stake) && (
        <span className={clsx(itemClassName, 'font-semibold text-teal-700')}>
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-teal-500"
            aria-hidden
          />
          Pays {formatMoney(stake.payoutIfWins)}
        </span>
      )}
      {stake.orders.map((order, i) => (
        <span key={i} className={clsx(itemClassName, 'text-ink-500')}>
          <span
            className="border-ink-400 h-1.5 w-1.5 shrink-0 rounded-full border"
            aria-hidden
          />
          <span className={compact ? 'sr-only' : undefined}>
            {order.against ? 'No' : 'Order'}{' '}
          </span>
          {order.against && compact ? 'No ' : ''}
          {formatMoney(order.amount)} at {formatFeedPrice(order.prob)}
        </span>
      ))}
    </div>
  )
}

/**
 * The account's stake on a game: what's in, what it's worth at the current
 * prices and the profit, plus open orders, with a link to the market to sell
 * or add.
 */
function PositionSummary(props: {
  stake: GameStake
  href: string
  className?: string
}) {
  const { stake, href, className } = props
  const profit = profitLabel(stake.profit)
  return (
    <Row
      className={clsx(
        'text-ink-600 min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums',
        className
      )}
    >
      <span
        className="h-1.5 w-1.5 shrink-0 rounded-full bg-teal-500"
        aria-hidden
      />
      <span className="sr-only">Your position:</span>
      {stake.hasShares && (
        <>
          <span className="whitespace-nowrap">
            {formatMoney(stake.invested)} in
          </span>
          <span className="text-ink-400" aria-hidden>
            ·
          </span>
          <span className="whitespace-nowrap">
            Worth {formatMoney(stake.value)}
          </span>
          <span
            className={clsx(
              'whitespace-nowrap font-semibold',
              profit.className
            )}
          >
            {profit.text}
          </span>
        </>
      )}
      {stake.openOrders > 0 && (
        <>
          {stake.hasShares && (
            <span className="text-ink-400" aria-hidden>
              ·
            </span>
          )}
          <span className="whitespace-nowrap">
            {stake.openOrders} open{' '}
            {stake.openOrders === 1 ? 'order' : 'orders'}
          </span>
        </>
      )}
      <Link
        href={href}
        className="text-primary-700 hover:text-primary-800 ml-auto whitespace-nowrap font-semibold"
      >
        Manage
      </Link>
    </Row>
  )
}

/**
 * Phones get the pipeline's short name when it is a real name ("Man City"),
 * otherwise a nickname derived from the full name ("Chiefs"). Three-letter
 * codes (BRA, KC) are left to the badge.
 */
function mobileTeamName(team: ScheduleTeam) {
  const short = team.shortName?.trim()
  if (short && short !== team.name && short.length > 3) return short
  return teamDisplayName(team.name)
}

/** Tint a chip briefly when its price moves (green up, red down), like an odds board. */
export function useProbFlash(pct: number): 'up' | 'down' | null {
  const [flash, setFlash] = useState<'up' | 'down' | null>(null)
  const prev = useRef(pct)
  useEffect(() => {
    if (prev.current === pct) return
    setFlash(pct > prev.current ? 'up' : 'down')
    prev.current = pct
    const t = setTimeout(() => setFlash(null), 900)
    return () => clearTimeout(t)
  }, [pct])
  return flash
}

/**
 * A game's status and score, compact, with whatever goes under it (its
 * props): the top of the game's own market page, where the bets are the
 * page's.
 */
export function GameScoreSummary(props: {
  game: ScheduleGame
  children?: ReactNode
}) {
  const { game, children } = props
  const score = gameScore(game)
  const teams = getGameDisplayTeams(game)
  const details = isSportsBdlEnabled() ? scoreboardDetailLines(game) : []
  const live = game.status === 'live'
  return (
    <section
      aria-label={`${teams[0].team.name} vs ${teams[1].team.name}`}
      className="border-ink-200 bg-canvas-0 overflow-hidden rounded-xl border"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 pt-2">
        <GameWhen game={game} />
        <span className="text-ink-500 text-xs">
          {game.league} · {dayjs(game.startTime).format('ddd, MMM D')}
        </span>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 px-3 py-2.5">
        {teams.map(({ team }, index) => (
          <div
            key={team.answerId}
            className={clsx(
              'flex min-w-0 items-center gap-2',
              index === 0 ? 'col-start-1' : 'col-start-3 flex-row-reverse'
            )}
          >
            <TeamBadge team={team} />
            <span
              className={clsx(
                'text-ink-1000 min-w-0 text-sm font-semibold leading-tight [text-wrap:balance]',
                index === 1 && 'text-right',
                game.winnerAnswerId &&
                  game.winnerAnswerId !== team.answerId &&
                  'text-ink-500'
              )}
            >
              {team.name}
              {game.winnerAnswerId === team.answerId && (
                <span className="text-ink-600 ml-1" aria-label="winner">
                  ✓
                </span>
              )}
            </span>
          </div>
        ))}
        <div className="col-start-2 row-start-1 text-center">
          {score ? (
            <span
              className={clsx(
                'whitespace-nowrap text-xl font-bold tabular-nums',
                live ? 'text-scarlet-600' : 'text-ink-1000'
              )}
              aria-label={teams
                .map(({ team, side }) => `${team.name} ${score[side]}`)
                .join(', ')}
            >
              {score[teams[0].side]}
              <span className="text-ink-400 mx-1.5 font-normal">–</span>
              {score[teams[1].side]}
            </span>
          ) : (
            <span className="text-ink-400 text-sm font-medium">vs</span>
          )}
        </div>
      </div>
      {details.length > 0 && (
        <ul className="text-ink-500 flex flex-wrap gap-x-3 gap-y-1 px-3 pb-2 text-xs tabular-nums">
          {details.map((detail) => (
            <li key={detail}>{detail}</li>
          ))}
        </ul>
      )}
      {children}
    </section>
  )
}

export function GameRowSkeleton(props: { variant?: 'compact' | 'card' }) {
  const { variant = 'card' } = props
  const teams = (
    <Col className="gap-2">
      <div className="bg-ink-100 h-5 w-2/3 rounded" />
      <div className="bg-ink-100 h-5 w-1/2 rounded" />
    </Col>
  )
  if (variant === 'card') {
    return (
      <div className="border-ink-200 bg-canvas-0 animate-pulse rounded-lg border">
        <div className="border-ink-100 border-b px-3 py-3">
          <div className="bg-ink-100 h-4 w-24 rounded" />
        </div>
        <div className="px-3 py-3">{teams}</div>
        <div className="border-ink-100 border-t px-3 py-3">
          <div className="bg-ink-100 h-3 w-40 rounded" />
        </div>
      </div>
    )
  }
  // A list row's shape: when, two outcomes with their prices, the actions.
  return (
    <div className="@container/row animate-pulse" aria-hidden>
      <div className={LIST_ROW.grid}>
        <div className={LIST_ROW.meta}>
          <div className={clsx(LIST_ROW.when, 'bg-ink-100 h-4 w-14 rounded')} />
        </div>
        <div className={clsx(LIST_ROW.body, 'grid grid-cols-2 gap-4')}>
          {[0, 1].map((i) => (
            <div key={i} className="flex items-center gap-2">
              <div className="bg-ink-100 h-6 w-6 shrink-0 rounded-lg" />
              <div className="bg-ink-100 h-4 flex-1 rounded" />
              <div className="bg-ink-100 h-9 w-14 shrink-0 rounded-lg" />
            </div>
          ))}
        </div>
        <div className={LIST_ROW.actions}>
          <div className="bg-ink-100 h-4 w-12 rounded" />
        </div>
      </div>
    </div>
  )
}
