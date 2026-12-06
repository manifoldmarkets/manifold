import { CheckIcon, PauseIcon, PlayIcon, XIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { capitalize } from 'lodash'
import Link from 'next/link'
import { ReactNode, useEffect, useState } from 'react'

import {
  AI_BOARD_LIKELY,
  AI_BOARD_LONG_SHOT,
  AI_BOARD_MIN_TRADERS,
  AI_BOARD_THEMES,
  AiBoardBand,
  AiBoardColumns,
  AiBoardEntry,
  AiBoardTheme,
  AiBoardView,
  AiHubBoard,
  AiHubBoardItem,
  aiBoardBand,
  aiBoardColumns,
  aiBoardFrameYearsAgo,
  aiBoardMonthLabel,
  aiBoardTrail,
  aiBoardViewAt,
} from 'common/ai-board'
import { formatAiOdds } from 'common/ai-hub'
import { BinaryContract, CPMMMultiContract, Contract } from 'common/contract'
import { TRADE_TERM } from 'common/envs/constants'
import { BetDialog } from 'web/components/bet/bet-dialog'
import { TradeDialog } from 'web/components/bet/trade-ticket'
import { isClosed } from 'web/components/contract/contracts-table'
import { Col } from 'web/components/layout/col'
import { MODAL_CLASS, Modal } from 'web/components/layout/modal'
import { useLiveContract } from 'web/hooks/use-contract'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import { onSignedOutBetPress } from 'web/lib/util/signed-out-bet'
import { useYearSlider } from './use-year-slider'

const LOCATION = 'ai hub'
// How long the timelapse stays on each month.
const PLAY_MS = 260
// Cards a column shows before "Show all": fewer on a phone, where the columns
// are stacked.
const ROWS = 5
const PHONE_ROWS = 3

// The four colours are one hue from dark to light for the odds, and the
// site's "yes" teal for done. Checked for colour-blind separation and against
// the card in both themes with the dataviz palette validator.
const SWATCH: Record<AiBoardBand, string> = {
  done: 'bg-teal-600 dark:bg-teal-400',
  likely: 'bg-primary-700',
  tossup: 'bg-primary-500',
  longshot: 'bg-primary-400',
  waiting: 'bg-ink-300',
  missed: 'bg-ink-400',
  unasked: 'border-ink-400 border border-dashed',
}

const BAND_LABEL: Record<AiBoardBand, string> = {
  done: 'Done',
  likely: 'Likely',
  tossup: 'Toss-ups',
  longshot: 'Long shots',
  waiting: 'No odds yet',
  missed: 'Missed the deadline',
  unasked: 'Not asked yet',
}

const pct = (share: number) => `${Math.round(share * 100)}%`

const COLUMNS: { band: AiBoardBand; sub: string }[] = [
  { band: 'done', sub: 'It happened' },
  { band: 'likely', sub: `${pct(AI_BOARD_LIKELY)} or more` },
  {
    band: 'tossup',
    sub: `${pct(AI_BOARD_LONG_SHOT)} to ${pct(AI_BOARD_LIKELY)}`,
  },
  { band: 'longshot', sub: `Under ${pct(AI_BOARD_LONG_SHOT)}, wildest first` },
]

const viewText = (view: AiBoardView) =>
  view.kind === 'open'
    ? formatAiOdds(view.prob)
    : view.kind === 'done'
    ? 'done'
    : view.kind === 'missed'
    ? 'missed the deadline'
    : view.kind === 'waiting'
    ? 'no odds yet'
    : 'not asked yet'

// "AI's to-do list": every item under how likely it is, with a slider that
// winds the whole board back to any month since January 2023.
export function AiBoardSection(props: {
  board: AiHubBoard
  updatedTime: number
}) {
  const { board, updatedTime } = props
  const { times } = board
  const last = times.length - 1
  const [picked, setPicked] = useState<number>()
  const frame = picked !== undefined && picked <= last ? picked : undefined
  const [playing, setPlaying] = useState(false)
  const [theme, setTheme] = useState<AiBoardTheme>()
  const [showAll, setShowAll] = useState(false)
  const [open, setOpen] = useState<{ key: string; bet: boolean }>()
  const user = useUser()

  useEffect(() => {
    if (!playing) return
    const timer = setTimeout(() => {
      if (frame === undefined || frame >= last) {
        setPlaying(false)
        setPicked(undefined)
      } else setPicked(frame + 1)
    }, PLAY_MS)
    return () => clearTimeout(timer)
  }, [playing, frame, last])

  const themes = AI_BOARD_THEMES.filter((t) =>
    board.items.some((item) => item.theme === t.key)
  )
  const items = theme
    ? board.items.filter((item) => item.theme === theme)
    : board.items
  const columns = aiBoardColumns(items, times, frame)
  const rewound = frame !== undefined
  const opened = open && board.items.find((item) => item.key === open.key)

  const openItem = (item: AiHubBoardItem) => {
    track('click ai hub board item', {
      key: item.key,
      contractId: item.contractId,
      rewound,
    })
    setPlaying(false)
    setOpen({ key: item.key, bet: false })
  }

  const bet = (item: AiHubBoardItem) => {
    track('bet intent', {
      location: LOCATION,
      token: 'MANA',
      contractId: item.contractId,
      signedOut: !user,
      line: item.key,
    })
    if (!user) {
      onSignedOutBetPress({
        contractId: item.contractId,
        location: LOCATION,
        surface: 'button',
      })
      return
    }
    setOpen({ key: item.key, bet: true })
  }

  return (
    <div className="bg-canvas-0 border-ink-200 dark:border-ink-300 flex flex-col gap-4 rounded-xl border p-4 sm:p-5">
      <BoardBar columns={columns} />

      {times.length > 1 && (
        <BoardSlider
          times={times}
          frame={frame}
          setFrame={(to) => {
            setPlaying(false)
            setPicked(to)
          }}
          playing={playing}
          onPlay={() => {
            if (playing) return setPlaying(false)
            track('ai hub board rewind', { action: 'play' })
            if (frame === undefined || frame >= last) setPicked(0)
            setPlaying(true)
          }}
          unasked={columns.unasked.length}
        />
      )}

      {themes.length > 1 && (
        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label="Show one kind of thing"
        >
          <Chip
            pressed={theme === undefined}
            onClick={() => setTheme(undefined)}
          >
            Everything
          </Chip>
          {themes.map((t) => (
            <Chip
              key={t.key}
              pressed={theme === t.key}
              onClick={() => {
                track('ai hub board theme', { theme: t.key })
                setTheme(theme === t.key ? undefined : t.key)
              }}
            >
              {t.label}
            </Chip>
          ))}
        </div>
      )}

      <div className="grid gap-x-3 gap-y-5 sm:grid-cols-2 xl:grid-cols-4">
        {COLUMNS.map(({ band, sub }) => (
          <BoardColumn
            key={band}
            band={band}
            sub={sub}
            entries={columns[band]}
            showAll={showAll}
            onShowAll={() => {
              track('ai hub board show all')
              setShowAll(true)
            }}
            rewound={rewound}
            times={times}
            onOpen={openItem}
          />
        ))}
      </div>

      <div className="flex flex-col gap-2">
        {(['waiting', 'missed', 'unasked'] as const).map(
          (band) =>
            columns[band].length > 0 && (
              <BoardTray
                key={band}
                band={band}
                entries={columns[band]}
                onOpen={openItem}
              />
            )
        )}
      </div>

      <div className="border-ink-200 dark:border-ink-300 text-ink-600 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2 border-t pt-3 text-sm">
        <p className="max-w-3xl">
          The odds on each line are a market’s price. Tap a line for the exact
          question. A few pay out if the thing happens at all, whoever does it.
        </p>
        {showAll && (
          <button
            type="button"
            className="text-primary-700 shrink-0 font-medium hover:underline"
            onClick={() => setShowAll(false)}
          >
            Show fewer
          </button>
        )}
      </div>

      {opened && !open.bet && (
        <BoardDetail
          item={opened}
          times={times}
          frame={frame}
          updatedTime={updatedTime}
          onBet={() => bet(opened)}
          setOpen={(to) => !to && setOpen(undefined)}
        />
      )}
      {opened && open.bet && (
        <BoardBet item={opened} setOpen={(to) => !to && setOpen(undefined)} />
      )}
    </div>
  )
}

function Chip(props: {
  pressed: boolean
  onClick: () => void
  children: ReactNode
}) {
  const { pressed, onClick, children } = props
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={clsx(
        'rounded-full border px-3 py-1 text-sm font-medium transition-colors',
        pressed
          ? 'bg-primary-600 border-primary-600 text-canvas-0'
          : 'border-ink-300 text-ink-700 hover:border-primary-400 hover:text-primary-700'
      )}
    >
      {children}
    </button>
  )
}

// The whole list as one bar: how much of it is done, likely, a toss-up or a
// long shot, and, wound back, how much had not been asked yet.
function BoardBar(props: { columns: AiBoardColumns }) {
  const { columns } = props
  const always: AiBoardBand[] = ['done', 'likely', 'tossup', 'longshot']
  const bands = (Object.keys(BAND_LABEL) as AiBoardBand[]).filter(
    (band) => always.includes(band) || columns[band].length > 0
  )
  const summary = bands
    .map((band) => `${columns[band].length} ${BAND_LABEL[band].toLowerCase()}`)
    .join(', ')
  return (
    <div className="flex flex-col gap-2">
      <div className="flex h-3 w-full gap-0.5" role="img" aria-label={summary}>
        {bands.map(
          (band) =>
            columns[band].length > 0 && (
              <div
                key={band}
                className={clsx(
                  'min-w-[3px] basis-0 rounded-sm transition-[flex-grow] duration-200',
                  SWATCH[band]
                )}
                style={{ flexGrow: columns[band].length }}
              />
            )
        )}
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm" aria-hidden>
        {bands.map((band) => (
          <li key={band} className="flex items-center gap-1.5">
            <span className={clsx('h-2.5 w-2.5 rounded-sm', SWATCH[band])} />
            <span className="text-ink-1000 font-semibold tabular-nums">
              {columns[band].length}
            </span>
            <span className="text-ink-600">
              {BAND_LABEL[band].toLowerCase()}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function BoardSlider(props: {
  times: number[]
  // Undefined is today.
  frame: number | undefined
  setFrame: (frame: number | undefined) => void
  playing: boolean
  onPlay: () => void
  unasked: number
}) {
  const { times, frame, setFrame, playing, onPlay, unasked } = props
  // One stop past the last month is today.
  const today = times.length
  const month = frame === undefined ? undefined : times[frame]
  const jumps = [3, 2, 1].flatMap((years) => {
    const to = aiBoardFrameYearsAgo(times, years)
    return to === undefined
      ? []
      : [{ to, label: years === 1 ? '1 year ago' : `${years} years ago` }]
  })
  const jumpClass =
    'border-ink-300 text-ink-700 hover:border-primary-400 aria-pressed:bg-primary-600 aria-pressed:border-primary-600 rounded-md border px-2 py-1 text-xs font-medium transition-colors aria-pressed:text-canvas-0'

  return (
    <div className="bg-canvas-50 flex flex-col gap-2 rounded-lg p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-ink-1000 text-lg font-semibold leading-none">
          {month === undefined ? 'Today' : aiBoardMonthLabel(month)}
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          <div
            className="flex flex-wrap gap-1.5"
            role="group"
            aria-label="Jump to a time"
          >
            {jumps.map((jump) => (
              <button
                key={jump.label}
                type="button"
                className={jumpClass}
                aria-pressed={frame === jump.to}
                onClick={() => {
                  track('ai hub board rewind', {
                    action: 'jump',
                    to: jump.label,
                  })
                  setFrame(jump.to)
                }}
              >
                {jump.label}
              </button>
            ))}
            <button
              type="button"
              className={jumpClass}
              aria-pressed={frame === undefined}
              onClick={() => setFrame(undefined)}
            >
              Today
            </button>
          </div>
          <button
            type="button"
            className="bg-primary-600/10 text-primary-700 hover:bg-primary-600 flex items-center gap-1 rounded-md px-2 py-1 text-xs font-semibold transition-colors hover:text-white"
            aria-label={playing ? 'Pause the timelapse' : 'Play the timelapse'}
            onClick={onPlay}
          >
            {playing ? (
              <PauseIcon className="h-3.5 w-3.5" aria-hidden />
            ) : (
              <PlayIcon className="h-3.5 w-3.5" aria-hidden />
            )}
            {playing ? 'Pause' : 'Play'}
          </button>
        </div>
      </div>
      <input
        type="range"
        className="accent-primary-600 w-full cursor-pointer"
        min={0}
        max={today}
        step={1}
        value={frame ?? today}
        aria-label="Wind the list back"
        aria-valuetext={
          month === undefined ? 'Today' : aiBoardMonthLabel(month)
        }
        onChange={(e) => {
          const to = Number(e.target.value)
          setFrame(to >= today ? undefined : to)
        }}
        onPointerUp={() => track('ai hub board rewind', { action: 'slide' })}
      />
      <div
        className="text-ink-500 flex justify-between text-xs tabular-nums"
        aria-hidden
      >
        <span>{aiBoardMonthLabel(times[0])}</span>
        <span>Today</span>
      </div>
      {/* Quiet while playing, so a screen reader isn't read every month. */}
      <p
        className="text-ink-600 text-sm"
        aria-live={playing ? 'off' : 'polite'}
      >
        {month === undefined
          ? 'Slide back, or press play, to see what traders thought before.'
          : `The list as it stood at the start of ${aiBoardMonthLabel(month)}.${
              unasked === 0
                ? ''
                : unasked === 1
                ? ' One thing had no market yet.'
                : ` ${unasked} things had no market yet.`
            }`}
      </p>
    </div>
  )
}

function BoardColumn(props: {
  band: AiBoardBand
  sub: string
  entries: AiBoardEntry[]
  showAll: boolean
  onShowAll: () => void
  rewound: boolean
  times: number[]
  onOpen: (item: AiHubBoardItem) => void
}) {
  const { band, sub, entries, showAll, onShowAll, rewound, times, onOpen } =
    props
  const shown = showAll ? entries : entries.slice(0, ROWS)
  const more = entries.length - ROWS
  const morePhone = entries.length - PHONE_ROWS
  return (
    <section
      className="flex min-w-0 flex-col gap-2"
      aria-label={BAND_LABEL[band]}
    >
      <div className="flex items-baseline gap-2">
        <span
          className={clsx('h-2.5 w-2.5 shrink-0 rounded-sm', SWATCH[band])}
          aria-hidden
        />
        <h3 className="text-ink-1000 font-semibold">{BAND_LABEL[band]}</h3>
        <span className="text-ink-600 text-sm tabular-nums">
          {entries.length}
        </span>
        <span className="text-ink-500 ml-auto truncate text-xs">{sub}</span>
      </div>
      {/* The height of a full column is held while the slider moves, so the
          page below does not jump. */}
      <ul
        className={clsx(
          'flex flex-col gap-2',
          !showAll && 'min-h-[14.5rem] sm:min-h-[24.5rem]'
        )}
      >
        {shown.map(({ item, view }, i) => (
          <li
            key={item.key}
            className={clsx(!showAll && i >= PHONE_ROWS && 'hidden sm:block')}
          >
            <BoardCard
              item={item}
              view={view}
              today={rewound ? aiBoardViewAt(item, times) : undefined}
              onOpen={() => onOpen(item)}
            />
          </li>
        ))}
        {entries.length === 0 && (
          <li className="border-ink-300 text-ink-500 flex h-[4.5rem] items-center justify-center rounded-lg border border-dashed text-sm">
            {rewound ? 'Nothing here yet' : 'Nothing here'}
          </li>
        )}
      </ul>
      <div className="h-5 text-sm">
        {!showAll && morePhone > 0 && (
          <button
            type="button"
            className="text-primary-700 font-medium hover:underline"
            onClick={onShowAll}
          >
            <span className="sm:hidden">Show all {entries.length}</span>
            {more > 0 && (
              <span className="hidden sm:inline">
                Show all {entries.length}
              </span>
            )}
          </button>
        )}
      </div>
    </section>
  )
}

// What changed between the month shown and today, for a card wound back.
const sinceText = (then: AiBoardView, today: AiBoardView) => {
  if (then.kind === today.kind && then.kind !== 'open') return ''
  if (today.kind === 'done') return 'done since'
  if (today.kind === 'missed') return 'missed since'
  if (today.kind !== 'open') return ''
  const arrow =
    then.kind !== 'open' ||
    Math.round(then.prob * 100) === Math.round(today.prob * 100)
      ? ''
      : today.prob > then.prob
      ? ' ↑'
      : ' ↓'
  return `now ${formatAiOdds(today.prob)}${arrow}`
}

const metaText = (item: AiHubBoardItem, view: AiBoardView) =>
  view.kind === 'done' && item.resolvedTime !== undefined
    ? `Done ${aiBoardMonthLabel(item.resolvedTime)}`
    : view.kind === 'unasked'
    ? `Asked from ${aiBoardMonthLabel(item.createdTime)}`
    : item.when

function BoardCard(props: {
  item: AiHubBoardItem
  view: AiBoardView
  // Set when the board is wound back: what the item shows today.
  today: AiBoardView | undefined
  onOpen: () => void
}) {
  const { item, view, today, onOpen } = props
  const since = today ? sinceText(view, today) : ''
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`${item.label}, ${item.when}: ${viewText(view)}${
        since ? `, ${since.replace(' ↑', ', up').replace(' ↓', ', down')}` : ''
      }`}
      onClick={onOpen}
      className="bg-canvas-0 border-ink-200 dark:border-ink-300 hover:border-primary-400 flex h-[4.5rem] w-full items-center gap-3 rounded-lg border px-3 text-left transition-colors"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ink-900 line-clamp-2 text-sm font-medium leading-snug">
          {item.label}
        </span>
        <span className="text-ink-500 truncate text-xs">
          {metaText(item, view)}
          {since && ` · ${since}`}
        </span>
      </span>
      <BoardMark view={view} />
    </button>
  )
}

// The right-hand end of a card: the odds over a thin bar, or a tick or cross
// once it is settled.
function BoardMark(props: { view: AiBoardView; large?: boolean }) {
  const { view, large } = props
  if (view.kind === 'open')
    return (
      <span className="flex shrink-0 flex-col items-end gap-1.5">
        <span
          className={clsx(
            'text-ink-1000 font-semibold tabular-nums leading-none',
            large ? 'text-4xl' : 'text-xl'
          )}
        >
          {formatAiOdds(view.prob)}
        </span>
        <span
          className={clsx(
            'bg-ink-200 block h-1 overflow-hidden rounded-full',
            large ? 'w-24' : 'w-12'
          )}
          aria-hidden
        >
          <span
            className={clsx(
              'block h-full rounded-full',
              SWATCH[aiBoardBand(view)]
            )}
            style={{ width: `${Math.max(4, Math.round(view.prob * 100))}%` }}
          />
        </span>
      </span>
    )
  const size = large ? 'h-10 w-10' : 'h-7 w-7'
  const icon = large ? 'h-6 w-6' : 'h-4 w-4'
  if (view.kind === 'done')
    return (
      <span
        className={clsx(
          'flex shrink-0 items-center justify-center rounded-full',
          size,
          SWATCH.done
        )}
        aria-hidden
      >
        <CheckIcon className={clsx('text-canvas-0', icon)} />
      </span>
    )
  if (view.kind === 'missed')
    return (
      <span
        className={clsx(
          'bg-ink-200 flex shrink-0 items-center justify-center rounded-full',
          size
        )}
        aria-hidden
      >
        <XIcon className={clsx('text-ink-600', icon)} />
      </span>
    )
  return (
    <span className="text-ink-400 shrink-0 text-xl leading-none" aria-hidden>
      –
    </span>
  )
}

// The items that are in none of the four columns, in one row that scrolls
// sideways, so the board keeps its height while the slider moves.
function BoardTray(props: {
  band: 'waiting' | 'missed' | 'unasked'
  entries: AiBoardEntry[]
  onOpen: (item: AiHubBoardItem) => void
}) {
  const { band, entries, onOpen } = props
  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
      <p className="text-ink-600 shrink-0 text-sm font-medium">
        {BAND_LABEL[band]}{' '}
        <span className="text-ink-500 font-normal tabular-nums">
          {entries.length}
        </span>
      </p>
      <ul className="scrollbar-hide flex min-w-0 gap-1.5 overflow-x-auto pr-8 [mask-image:linear-gradient(to_right,black_calc(100%-2.5rem),transparent)]">
        {entries.map(({ item, view }) => (
          <li key={item.key} className="shrink-0">
            <button
              type="button"
              aria-haspopup="dialog"
              aria-label={`${item.label}, ${item.when}: ${viewText(view)}`}
              onClick={() => onOpen(item)}
              className={clsx(
                'hover:border-primary-400 flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-1 text-xs transition-colors',
                band === 'unasked'
                  ? 'border-ink-300 text-ink-500 border-dashed'
                  : 'border-ink-200 dark:border-ink-300 text-ink-700'
              )}
            >
              {band === 'missed' && (
                <XIcon className="text-ink-500 h-3 w-3" aria-hidden />
              )}
              {item.label}
              <span className="text-ink-500">
                {band === 'unasked'
                  ? aiBoardMonthLabel(item.createdTime)
                  : item.when}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

const marketHref = (item: AiHubBoardItem) =>
  `/${item.creatorUsername}/${item.slug}`

function BoardDetail(props: {
  item: AiHubBoardItem
  times: number[]
  frame: number | undefined
  updatedTime: number
  onBet: () => void
  setOpen: (open: boolean) => void
}) {
  const { item, times, frame, updatedTime, onBet, setOpen } = props
  const today = aiBoardViewAt(item, times)
  const then =
    frame === undefined ? undefined : aiBoardViewAt(item, times, frame)
  const theme = AI_BOARD_THEMES.find((t) => t.key === item.theme)
  const canBet =
    (today.kind === 'open' || today.kind === 'waiting') &&
    (item.closeTime === undefined || item.closeTime > updatedTime)

  return (
    <Modal
      open
      setOpen={setOpen}
      ariaLabel={item.label}
      className={clsx(MODAL_CLASS, 'pointer-events-auto')}
    >
      <Col className="w-full gap-4">
        <div className="flex flex-col gap-1">
          <p className="text-ink-500 text-xs font-medium uppercase tracking-wide">
            {theme ? `${theme.label} · ` : ''}
            {item.when}
          </p>
          <h3 className="text-ink-1000 text-xl font-semibold leading-snug">
            {item.label}
          </h3>
        </div>

        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <BoardMark view={today} large />
            <p className="text-ink-600 text-sm">
              {today.kind === 'open'
                ? 'chance, by today’s price'
                : today.kind === 'done' && item.resolvedTime !== undefined
                ? `Done in ${aiBoardMonthLabel(item.resolvedTime)}`
                : today.kind === 'missed'
                ? 'It did not happen by the deadline'
                : item.answerId !== undefined
                ? 'No odds until more people have traded it'
                : `No odds until ${AI_BOARD_MIN_TRADERS} people have traded it`}
            </p>
          </div>
          {canBet && (
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={onBet}
              className="bg-primary-600 hover:bg-primary-700 text-canvas-0 shrink-0 rounded-md px-4 py-2 text-sm font-semibold transition-colors"
            >
              {capitalize(TRADE_TERM)}
            </button>
          )}
        </div>

        {then && frame !== undefined && (
          <p className="bg-canvas-50 text-ink-700 rounded-md px-3 py-2 text-sm">
            At the start of {aiBoardMonthLabel(times[frame])}:{' '}
            <span className="text-ink-1000 font-semibold">
              {then.kind === 'unasked'
                ? `not asked yet. ${
                    item.answerId === undefined
                      ? 'Its market opened in'
                      : 'It was first asked in'
                  } ${aiBoardMonthLabel(item.createdTime)}.`
                : viewText(then)}
            </span>
          </p>
        )}

        <BoardTrail
          item={item}
          times={times}
          frame={frame}
          updatedTime={updatedTime}
        />

        <div className="border-ink-200 dark:border-ink-300 flex flex-col gap-1 border-t pt-3">
          <p className="text-ink-500 text-xs">The market behind this line</p>
          <Link
            href={marketHref(item)}
            className="text-primary-700 font-medium leading-snug hover:underline"
            onClick={() =>
              track('click ai hub market', {
                slug: item.slug,
                contractId: item.contractId,
                section: 'board',
              })
            }
          >
            {item.question}
          </Link>
          {item.answerText && (
            <p className="text-ink-700 text-sm">Answer: {item.answerText}</p>
          )}
          <p className="text-ink-500 text-xs">
            {item.traders.toLocaleString('en-US')}{' '}
            {item.traders === 1 ? 'trader' : 'traders'} ·{' '}
            {/* One answer of a set dates from when it was added, which can
                be after its market opened. */}
            {item.answerId === undefined ? 'opened' : 'asked since'}{' '}
            {aiBoardMonthLabel(item.createdTime)}
          </p>
        </div>
      </Col>
    </Modal>
  )
}

// An item's odds month by month. It works as a slider: the pointer, a tap or
// the arrow keys pick a month and its number is read out below.
function BoardTrail(props: {
  item: AiHubBoardItem
  times: number[]
  frame: number | undefined
  updatedTime: number
}) {
  const { item, times, frame, updatedTime } = props
  const points = aiBoardTrail(item, times, updatedTime)
  const W = 320
  const H = 96
  const pad = { left: 30, right: 8, top: 8, bottom: 8 }
  const start = points[0]?.time ?? 0
  const end = Math.max(points[points.length - 1]?.time ?? 0, start + 1)
  const x = (time: number) =>
    pad.left + ((time - start) / (end - start)) * (W - pad.left - pad.right)
  const y = (prob: number) => pad.top + (1 - prob) * (H - pad.top - pad.bottom)
  const xs = points.map((p) => x(p.time))
  const slider = useYearSlider({ xs, width: W })
  if (points.length < 2) return null

  const settled = item.status === 'done' || item.status === 'missed'
  const lastIndex = points.length - 1
  const pointLabel = (i: number) => {
    const point = points[i]
    const isEnd = i === lastIndex
    return isEnd && settled
      ? `${item.status === 'done' ? 'Done' : 'Missed'} in ${aiBoardMonthLabel(
          point.time
        )}`
      : `${isEnd ? 'Today' : aiBoardMonthLabel(point.time)}: ${formatAiOdds(
          point.prob
        )}`
  }
  const at = slider.picked
  const shown = at ?? lastIndex
  const marker =
    frame !== undefined && times[frame] >= start && times[frame] <= end
      ? x(times[frame])
      : undefined

  return (
    <div className="flex flex-col gap-1">
      <div
        ref={slider.chart}
        role="slider"
        tabIndex={0}
        aria-label={`Odds over time for: ${item.label}`}
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={lastIndex}
        aria-valuenow={shown}
        aria-valuetext={pointLabel(shown)}
        onKeyDown={slider.onKeyDown}
        onFocus={slider.onFocus}
        onBlur={slider.onBlur}
        className="focus-visible:outline-primary-500 rounded-md"
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="block w-full touch-none select-none"
          aria-hidden
        >
          {[0, 0.5, 1].map((level) => (
            <g key={level}>
              <line
                x1={pad.left}
                x2={W - pad.right}
                y1={y(level)}
                y2={y(level)}
                className="stroke-ink-200"
                strokeWidth={1}
              />
              <text
                x={pad.left - 5}
                y={y(level) + 3}
                textAnchor="end"
                className="fill-ink-500 text-[9px] tabular-nums"
              >
                {pct(level)}
              </text>
            </g>
          ))}
          {marker !== undefined && (
            <line
              x1={marker}
              x2={marker}
              y1={pad.top}
              y2={H - pad.bottom}
              className="stroke-ink-400"
              strokeWidth={1}
              strokeDasharray="3 3"
            />
          )}
          <polyline
            points={points.map((p) => `${x(p.time)},${y(p.prob)}`).join(' ')}
            fill="none"
            className="stroke-primary-600"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {at !== undefined && (
            <line
              x1={xs[at]}
              x2={xs[at]}
              y1={pad.top}
              y2={H - pad.bottom}
              className="stroke-ink-500"
              strokeWidth={1}
            />
          )}
          <circle
            cx={xs[shown]}
            cy={y(points[shown].prob)}
            r={4}
            className={clsx(
              'stroke-canvas-0',
              shown === lastIndex && item.status === 'done'
                ? 'fill-teal-600 dark:fill-teal-400'
                : 'fill-primary-600'
            )}
            strokeWidth={2}
          />
          <rect
            x={0}
            y={0}
            width={W}
            height={H}
            fill="transparent"
            onPointerMove={slider.onPointer}
            onPointerDown={slider.onPointer}
            onPointerLeave={slider.onPointerLeave}
          />
        </svg>
      </div>
      <p className="text-ink-600 text-xs tabular-nums" aria-hidden>
        {at === undefined
          ? `${pointLabel(0)} → ${pointLabel(lastIndex)}`
          : pointLabel(at)}
      </p>
    </div>
  )
}

// The page holds a few facts about each market, not the market. The ticket
// needs all of it, so it is fetched when someone goes to bet.
function BoardBet(props: {
  item: AiHubBoardItem
  setOpen: (open: boolean) => void
}) {
  const { item, setOpen } = props
  // undefined while it loads, null if it didn't.
  const [contract, setContract] = useState<Contract | null>()
  useEffect(() => {
    let current = true
    api('get-contract', { contractId: item.contractId })
      .then((loaded) => current && setContract(loaded))
      .catch(() => current && setContract(null))
    return () => {
      current = false
    }
  }, [item.contractId])

  if (contract)
    return <BoardTicket item={item} contract={contract} setOpen={setOpen} />
  return (
    <BoardNote item={item} setOpen={setOpen}>
      {contract === null ? 'This market didn’t load.' : 'Loading the market…'}
    </BoardNote>
  )
}

function BoardNote(props: {
  item: AiHubBoardItem
  setOpen: (open: boolean) => void
  children: ReactNode
}) {
  const { item, setOpen, children } = props
  return (
    <Modal
      open
      setOpen={setOpen}
      ariaLabel={item.label}
      className={clsx(MODAL_CLASS, 'pointer-events-auto')}
    >
      <Col className="w-full gap-2">
        <p className="text-ink-700" role="status">
          {children}
        </p>
        <Link
          href={marketHref(item)}
          className="text-primary-700 font-medium hover:underline"
        >
          Open the market
        </Link>
      </Col>
    </Modal>
  )
}

// The ticket follows the market itself, not the copy that was fetched.
function BoardTicket(props: {
  item: AiHubBoardItem
  contract: Contract
  setOpen: (open: boolean) => void
}) {
  const { item, setOpen } = props
  const contract = useLiveContract(props.contract)
  const shut = contract.isResolved || isClosed(contract)

  if (!shut && item.answerId === undefined && contract.outcomeType === 'BINARY')
    return (
      <BetDialog
        contract={contract as BinaryContract}
        open
        setOpen={setOpen}
        trackingLocation={LOCATION}
      />
    )

  const answers =
    item.answerId !== undefined && 'answers' in contract
      ? (contract as CPMMMultiContract).answers
      : []
  const answer = answers.find((a) => a.id === item.answerId)
  if (!shut && answer && !answer.resolution)
    return (
      <TradeDialog
        contract={contract as CPMMMultiContract}
        multiProps={{ answers, answerToBuy: answer }}
        open
        setOpen={setOpen}
        title={answer.text}
        question={contract.question}
        initialOutcome="YES"
        trackingLocation={LOCATION}
      />
    )

  return (
    <BoardNote item={item} setOpen={setOpen}>
      This market is closed.
    </BoardNote>
  )
}
