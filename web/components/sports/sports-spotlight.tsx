import clsx from 'clsx'
import { ChevronLeftIcon, ChevronRightIcon } from '@heroicons/react/solid'
import dayjs from 'dayjs'
import {
  FocusEvent,
  KeyboardEvent,
  ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { TbPlayerPauseFilled, TbPlayerPlayFilled } from 'react-icons/tb'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { formatJustTime } from 'client-common/lib/time'
import { raceDisplayName, RaceSessionEvent } from 'common/race-weekends'
import { formatFeedPrice } from 'common/sports-price'
import { gameScoreLabel } from 'common/sports-scoreboard'
import { ScheduleGame } from 'common/sports-schedule'
import { spotlightLabel } from 'common/sports-spotlight'
import { onTabKeyDown } from 'web/components/layout/tabs'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { spotlightNeighbors } from './board-layout'
import {
  gameScore,
  getGameDisplayTeams,
  observedGameLabel,
  previewGameState,
} from './game-feed-utils'
import { TeamBadge } from './game-row'
import { ScoreAge } from './score-freshness'
import { SportNavIcon } from './sport-nav-icon'
import styles from './sports-spotlight.module.css'
import { slideFrame, useSpotlightSwipe } from './use-spotlight-swipe'

/** How long each item has the spotlight. */
export const SPOTLIGHT_TURN_MS = 7000
/** How long a pick keeps the spotlight before the turns go on. */
export const SPOTLIGHT_PICK_HOLD_MS = 30_000

type SpotlightItem = ScheduleGame | RaceSessionEvent

/**
 * One scoreboard flanked by previews. With only two events, use the
 * two-row picker to avoid repeating a preview. In tighter spaces the
 * fixtures take turns in a swipeable carousel. The selected dot fills
 * toward the next turn. Picking a preview or a dot shows that event.
 * The turns wait while the mouse is over the spotlight or focus is in it
 * (a bet dialog opened from it included), for a
 * while after a pick, and while paused; under reduced motion they don't run.
 * The carousel slides share one grid cell, so it's as tall as the tallest and
 * nothing below moves. With one item it's just that hero.
 */
export function SportsSpotlight<T extends SpotlightItem>(props: {
  items: T[]
  showPicker: boolean
  /** The item's hero, made to fill the height of the shared cell. */
  renderHero: (item: T) => ReactNode
}) {
  const { items, showPicker, renderHero } = props
  const baseId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([])

  // The active item by id, so a refresh that reorders nothing keeps it. When
  // it drops out, the one now in its place takes over.
  const [activeId, setActiveId] = useState<string>()
  const lastIndex = useRef(0)
  const found = items.findIndex((item) => item.id === activeId)
  const activeIndex =
    found >= 0
      ? found
      : Math.max(0, Math.min(lastIndex.current, items.length - 1))
  const active = items[activeIndex]
  useEffect(() => {
    lastIndex.current = activeIndex
    if (active && active.id !== activeId) setActiveId(active.id)
  }, [activeIndex, active?.id, activeId])

  const multiple = items.length > 1
  const nextIndex = (activeIndex + 1) % items.length
  const adjacent = spotlightNeighbors(items.length, activeIndex)
  const neighbors = showPicker && adjacent
  const cards = !!neighbors
  const list = showPicker && !cards
  const carousel = !showPicker && multiple
  const reducedMotion = usePrefersReducedMotion()
  const visible = useIsPageVisible()
  const [paused, setPaused] = usePersistentInMemoryState(
    false,
    'sports-spotlight-paused'
  )
  const hovered = useMouseOver(rootRef)
  const inView = useInView(rootRef)
  const [focused, setFocused] = useState(false)
  const [held, setHeld] = useState(false)
  const holdTimer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => clearTimeout(holdTimer.current), [])
  const rotates = carousel && !reducedMotion
  // On a phone a short hero padded to the tallest one wastes a screen of
  // space, so the box takes the shown hero's height and eases between them.
  const phone = useIsPhone()
  const [phoneHeight, setPhoneHeight] = useState<number>()

  // A fixture change or a resize can remove a focused control without a blur.
  // Keep the hold if focus survived on a tab, game or its dialog.
  const itemsKey = items.map((item) => item.id).join(',')
  useEffect(() => {
    const current = document.activeElement
    if (focused && (!current || current === document.body)) setFocused(false)
  }, [itemsKey, activeId, showPicker, cards])

  const moves = useRef<Animation[]>([])
  useEffect(
    () => () => {
      for (const move of moves.current) move.cancel()
      moves.current = []
    },
    [itemsKey, cards, reducedMotion]
  )

  const select = (index: number) => {
    const item = items[index]
    if (!item) return
    setActiveId(item.id)
    setHeld(true)
    clearTimeout(holdTimer.current)
    holdTimer.current = setTimeout(() => setHeld(false), SPOTLIGHT_PICK_HOLD_MS)
  }

  const swipe = useSpotlightSwipe(
    carousel,
    reducedMotion,
    itemsKey,
    activeIndex,
    items.length,
    select
  )
  const running =
    rotates &&
    !swipe.pressed &&
    !paused &&
    !hovered &&
    !focused &&
    !held &&
    visible &&
    inView

  const pick = (index: number) => {
    if (!items[index]) return
    if (
      neighbors &&
      index !== activeIndex &&
      !reducedMotion &&
      rootRef.current
    ) {
      for (const move of moves.current) move.cancel()
      moves.current = moveCards(
        rootRef.current,
        index === neighbors.next ? 1 : -1
      )
    }
    if (carousel) swipe.slide(index, index === nextIndex ? 1 : -1)
    select(index)
  }
  const advance = () => {
    if (!running) return
    swipe.slide(nextIndex, 1)
    setActiveId(items[nextIndex].id)
  }
  // Focus anywhere inside, a bet dialog included (React events follow
  // portals), holds the turn: someone is reading or betting. A segment
  // clicked or tapped holds it as a pick instead, and the pause button never
  // does, so pressing Play plays.
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    const target = e.target
    if (target.closest('[data-spotlight-toggle]')) return
    if (target.closest('[data-spotlight-tab]') && !isFocusVisible(target))
      return
    setFocused(true)
  }

  const tabId = (index: number) => `${baseId}-tab-${index}`
  const panelId = (index: number) => `${baseId}-panel-${index}`

  return (
    <div
      ref={rootRef}
      role={items.length > 1 ? 'region' : undefined}
      aria-roledescription={carousel ? 'carousel' : undefined}
      aria-label={items.length > 1 ? 'Spotlight' : undefined}
      onFocus={onFocus}
      onBlur={() => setFocused(false)}
      className={clsx(
        'min-w-0',
        cards
          ? 'grid grid-cols-[minmax(0,1fr)_minmax(24rem,2fr)_minmax(0,1fr)] gap-x-3 gap-y-1.5'
          : list
          ? 'grid grid-cols-[minmax(0,1.7fr)_minmax(19rem,1fr)] gap-3'
          : 'flex flex-col gap-1.5'
      )}
    >
      {multiple && (
        <div
          className={clsx(
            'flex min-w-0',
            cards
              ? 'relative col-span-3 row-start-1 items-center justify-center'
              : list
              ? 'border-ink-200 bg-canvas-0 col-start-2 row-start-1 flex-col overflow-hidden rounded-2xl border'
              : 'items-center justify-between gap-1'
          )}
        >
          <div
            className={clsx(
              'flex items-center gap-1',
              list
                ? 'border-ink-100 border-b py-1 pl-4 pr-2'
                : cards
                ? 'h-8 w-full'
                : 'mr-auto'
            )}
          >
            <h2 className="text-ink-900 mr-auto text-sm font-semibold">
              Featured events
            </h2>
            <span
              className={
                !list ? 'sr-only' : 'text-ink-500 mr-1 text-xs tabular-nums'
              }
              aria-live={running ? 'off' : 'polite'}
            >
              {activeIndex + 1} / {items.length}
              {!list && <span> · {eventLabel(active).title}</span>}
            </span>
            {list &&
              ([ChevronLeftIcon, ChevronRightIcon] as const).map((Icon, i) => (
                <button
                  key={i}
                  type="button"
                  aria-label={
                    i ? 'Next featured event' : 'Previous featured event'
                  }
                  onClick={() =>
                    pick(
                      (activeIndex + (i ? 1 : -1) + items.length) % items.length
                    )
                  }
                  className="hover:bg-ink-100 text-ink-600 hover:text-ink-1000 focus-visible:ring-primary-500 flex h-8 w-8 items-center justify-center rounded-lg focus-visible:ring-2"
                >
                  <Icon className="h-4 w-4" aria-hidden />
                </button>
              ))}
          </div>
          <div
            role="tablist"
            aria-label="Spotlight events"
            aria-orientation={list ? 'vertical' : 'horizontal'}
            className={clsx(
              'grid min-w-0',
              cards
                ? 'absolute left-1/2 -translate-x-1/2 grid-flow-col'
                : list
                ? 'divide-ink-100 flex-1 auto-rows-fr divide-y'
                : 'grid-flow-col'
            )}
          >
            {items.map((item, index) => (
              <SpotlightTab
                key={item.id}
                item={item}
                list={list}
                selected={index === activeIndex}
                id={tabId(index)}
                controls={panelId(index)}
                tabRef={(el) => {
                  tabRefs.current[index] = el
                }}
                onPick={() => pick(index)}
                onKeyDown={(e) => {
                  if (list && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                    e.preventDefault()
                    const next =
                      (index +
                        (e.key === 'ArrowDown' ? 1 : -1) +
                        items.length) %
                      items.length
                    pick(next)
                    tabRefs.current[next]?.focus()
                    return
                  }
                  onTabKeyDown(e, activeIndex, items.length, pick, (i) =>
                    tabRefs.current[i]?.focus()
                  )
                }}
                progress={
                  <span
                    // Restarts with each turn: keyed by the item it times.
                    key={item.id}
                    className={clsx(
                      'bg-primary-600 absolute inset-0 origin-left rounded-full',
                      rotates && styles.progress
                    )}
                    style={
                      rotates
                        ? {
                            animationDuration: `${SPOTLIGHT_TURN_MS}ms`,
                            animationPlayState: running ? 'running' : 'paused',
                          }
                        : undefined
                    }
                    onAnimationEnd={advance}
                  />
                }
              />
            ))}
          </div>
          {rotates && (
            <button
              type="button"
              data-spotlight-toggle
              onClick={() => setPaused(!paused)}
              aria-label={paused ? 'Play the spotlight' : 'Pause the spotlight'}
              title={paused ? 'Play' : 'Pause'}
              className="text-ink-500 hover:bg-ink-50 hover:text-ink-1000 focus-visible:ring-primary-500 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2"
            >
              {paused ? (
                <TbPlayerPlayFilled className="h-3.5 w-3.5" aria-hidden />
              ) : (
                <TbPlayerPauseFilled className="h-3.5 w-3.5" aria-hidden />
              )}
            </button>
          )}
        </div>
      )}
      {/* Keep both browsing controls together before the scoreboard's actions. */}
      {neighbors &&
        (['previous', 'next'] as const).map((direction) => {
          const index = neighbors[direction]
          return (
            <SpotlightPreview
              key={direction}
              direction={direction}
              item={items[index]}
              onPick={() => pick(index)}
              controls={panelId(index)}
            />
          )
        })}
      <div
        ref={swipe.ref}
        {...swipe.handlers}
        data-spotlight-center
        className={clsx(
          'grid min-w-0 grow',
          cards &&
            'relative z-[1] col-start-2 row-start-2 origin-[50%_9rem] rounded-2xl shadow-md',
          list && 'col-start-1 row-start-1',
          carousel &&
            'relative -mr-3 overflow-hidden pr-[var(--peek)] [--peek:clamp(21px,7vw,36px)] [touch-action:pan-y_pinch-zoom] data-[sliding]:after:absolute data-[sliding]:after:inset-0 data-[sliding]:after:z-[3]',
          carousel && adjacent && '-ml-3 pl-[var(--peek)]',
          phone && carousel && 'items-start'
        )}
        style={
          phone && carousel && phoneHeight !== undefined
            ? {
                height: phoneHeight,
                transition: reducedMotion ? undefined : 'height 300ms ease-out',
              }
            : undefined
        }
      >
        {items.map((item, index) => (
          <SpotlightSlide
            key={item.id}
            id={panelId(index)}
            itemId={item.id}
            labelledBy={multiple ? tabId(index) : undefined}
            active={index === activeIndex}
            carousel={carousel}
            side={
              carousel && index !== activeIndex
                ? index === nextIndex
                  ? 1
                  : -1
                : undefined
            }
            onHeight={phone && carousel ? setPhoneHeight : undefined}
          >
            {renderHero(item)}
          </SpotlightSlide>
        ))}
        {/* The cards peeking in are inert, including their prices. Let a
            tap there select the card, just like its labelled preview below. */}
        {carousel &&
          (['previous', 'next'] as const).map((side) => {
            const index = side === 'next' ? nextIndex : adjacent?.previous
            if (index === undefined) return null
            return (
              <button
                key={side}
                type="button"
                tabIndex={-1}
                data-spotlight-tab
                aria-label={`Show ${eventLabel(items[index]).title}`}
                aria-controls={panelId(index)}
                onClick={() => pick(index)}
                className={clsx(
                  'absolute inset-y-2 z-[2] w-[var(--peek)]',
                  side === 'next' ? 'right-0' : 'left-0'
                )}
              />
            )
          })}
      </div>
      {carousel && (
        <div className="flex gap-2">
          {adjacent && (
            <SpotlightPreview
              compact
              direction="previous"
              item={items[adjacent.previous]}
              onPick={() => pick(adjacent.previous)}
              controls={panelId(adjacent.previous)}
            />
          )}
          <SpotlightPreview
            compact
            direction="next"
            item={items[nextIndex]}
            onPick={() => pick(nextIndex)}
            controls={panelId(nextIndex)}
          />
        </div>
      )}
    </div>
  )
}

// All three slots stay mounted. Animate the incoming game from its preview,
// the outgoing game toward the other side and the last preview in at the edge.
// Only explicit desktop picks move, never a live refresh or hover.
function moveCards(root: HTMLElement, direction: 1 | -1) {
  const center = root.querySelector<HTMLElement>('[data-spotlight-center]')
  const left = root.querySelector<HTMLElement>('[data-preview="previous"]')
  const right = root.querySelector<HTMLElement>('[data-preview="next"]')
  if (!center?.animate || !left || !right) return []
  const [from, to] = direction === 1 ? [right, left] : [left, right]
  const timing = { duration: 380, easing: 'cubic-bezier(.22,.75,.22,1)' }
  // Transform relative to the matchup, even when props are open below it.
  // Moving controls must not receive pointer clicks while crossing columns.
  return [
    center.animate(
      [
        {
          transform: `translateX(${direction * 75}%) scale(.52)`,
          opacity: 0.65,
          pointerEvents: 'none',
        },
        { transform: 'none', opacity: 1, pointerEvents: 'none' },
      ],
      timing
    ),
    to.animate(
      [
        {
          transform: `translateX(${direction * 150}%) scale(1.46)`,
          opacity: 0.9,
        },
        { transform: 'none', opacity: 1 },
      ],
      timing
    ),
    from.animate(
      [
        { transform: `translateX(${direction * 10}%) scale(.78)`, opacity: 0 },
        { transform: 'none', opacity: 1 },
      ],
      { ...timing, delay: 90, fill: 'backwards' }
    ),
  ]
}

// The mounted F1 hero remembers the chosen session. When multiple sessions
// are available, a selector opens that weekend, not necessarily the race.
function eventLabel(item: SpotlightItem) {
  const label = spotlightLabel(item)
  if (!('session' in item) && label.live) {
    const state = previewGameState(item)
    return { ...label, live: !state || state === 'live' }
  }
  if ('session' in item && item.weekend.sessions.length > 1)
    return {
      ...label,
      title: raceDisplayName(item.weekend.name),
      live: item.weekend.sessions.some((session) => session.status === 'live'),
    }
  return label
}

/** An event dot, or a full fixture summary in the two-item picker. */
function SpotlightTab(props: {
  item: SpotlightItem
  list: boolean
  selected: boolean
  id: string
  controls: string
  tabRef: (el: HTMLButtonElement | null) => void
  onPick: () => void
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void
  /** The bar that fills over the turn, shown while selected. */
  progress: ReactNode
}) {
  const { item, selected, progress, list } = props
  const { league, title, live } = eventLabel(item)
  const name = !list
    ? `${league} · ${title}${live ? ' · Live' : ''}`
    : undefined
  return (
    <button
      type="button"
      role="tab"
      data-spotlight-tab
      title={name}
      aria-label={name}
      ref={props.tabRef}
      id={props.id}
      aria-selected={selected}
      aria-controls={props.controls}
      tabIndex={selected ? 0 : -1}
      onClick={props.onPick}
      onKeyDown={props.onKeyDown}
      className={
        list
          ? clsx(
              'focus-visible:ring-primary-500 relative flex min-h-[48px] min-w-0 flex-col justify-center px-4 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset',
              selected
                ? 'bg-primary-50 text-ink-1000'
                : 'text-ink-600 hover:bg-ink-50 hover:text-ink-1000'
            )
          : 'focus-visible:ring-primary-500 group flex h-8 w-8 items-center justify-center rounded-lg focus-visible:ring-2'
      }
    >
      {list ? (
        <FixtureSummary item={item} selected={selected} />
      ) : (
        <span
          aria-hidden
          className={clsx(
            'relative h-1.5 overflow-hidden rounded-full motion-safe:transition-all',
            selected
              ? 'bg-primary-300 w-6'
              : 'bg-ink-300 group-hover:bg-primary-400 w-2 group-hover:w-4'
          )}
        >
          {selected && progress}
        </span>
      )}
    </button>
  )
}

function LiveBadge() {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-bold uppercase leading-4 tracking-wide text-white">
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-white" />
      Live
    </span>
  )
}

function PreviewScore({ score }: { score: number }) {
  return (
    <span className="text-ink-1000 ml-auto shrink-0 text-lg font-bold tabular-nums leading-5">
      <span className="sr-only">Score </span>
      {score}
    </span>
  )
}

/** Only the selected scoreboard has live controls. A preview is one target. */
function SpotlightPreview(props: {
  compact?: boolean
  direction: 'previous' | 'next'
  item: SpotlightItem
  onPick: () => void
  controls: string
}) {
  const { direction, item, onPick, controls } = props
  const { family, league, title, live } = eventLabel(item)
  const previous = direction === 'previous'
  const Arrow = previous ? ChevronLeftIcon : ChevronRightIcon
  const teams = 'session' in item ? [] : getGameDisplayTeams(item)
  const score = 'session' in item ? null : gameScore(item)
  if (props.compact) {
    return (
      <button
        type="button"
        data-spotlight-tab
        aria-controls={controls}
        onClick={onPick}
        className="border-ink-200 hover:border-primary-300 bg-canvas-0 focus-visible:ring-primary-500 group relative isolate flex min-w-0 flex-1 touch-manipulation items-center gap-1.5 overflow-hidden rounded-xl border px-2 py-1.5 text-left transition-colors focus-visible:ring-2 motion-safe:active:scale-[.98]"
      >
        <span className="sr-only">
          {previous ? 'Previous' : 'Next'} featured event,{' '}
        </span>
        <span
          aria-hidden
          className={clsx(
            'text-primary-500 absolute inset-0 -z-10 from-current to-transparent opacity-10 group-hover:opacity-20',
            previous ? 'bg-gradient-to-r' : 'bg-gradient-to-l'
          )}
          style={{ color: teams[previous ? 0 : 1]?.team.color ?? undefined }}
        />
        <Arrow
          className={clsx(
            'text-ink-600 h-4 w-4 shrink-0',
            !previous && 'order-last'
          )}
          aria-hidden
        />
        <span className="min-w-0 flex-1">
          <span className="text-ink-600 flex items-center gap-1 text-[11px] font-medium">
            <SportNavIcon sport={family} className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{league}</span>
            {live && (
              <span className="ml-auto shrink-0 whitespace-nowrap font-semibold tabular-nums text-red-600">
                Live {score && teams.map(({ side }) => score[side]).join('–')}
              </span>
            )}
          </span>
          <span className="text-ink-900 line-clamp-2 break-words text-[13px] font-semibold leading-4">
            {title}
          </span>
          <span className="text-ink-600 block text-[11px] leading-4">
            <FixtureTime item={item} compact />
          </span>
        </span>
      </button>
    )
  }
  return (
    <button
      type="button"
      aria-controls={controls}
      onClick={onPick}
      className={clsx(
        '@container/preview focus-visible:ring-primary-500 group relative row-start-2 mt-10 min-w-0 self-start rounded-2xl text-left hover:opacity-100 hover:saturate-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:saturate-100',
        live ? 'opacity-95' : 'opacity-[0.84] saturate-50',
        'motion-safe:transition motion-safe:duration-200 motion-safe:hover:scale-[1.035] motion-safe:focus-visible:scale-[1.035]',
        previous ? 'col-start-1' : 'col-start-3'
      )}
    >
      <span className="sr-only">
        {previous ? 'Previous' : 'Next'} featured event,{' '}
      </span>
      <span
        data-preview={direction}
        className="bg-canvas-0 border-ink-200 group-hover:border-primary-300 group-focus-visible:border-primary-300 pointer-events-none relative isolate block overflow-hidden rounded-2xl border group-hover:shadow-lg group-focus-visible:shadow-lg"
      >
        <span
          aria-hidden
          className="absolute inset-0 -z-10 opacity-[0.08] group-hover:opacity-[0.17] group-focus-visible:opacity-[0.17] motion-safe:transition-opacity"
        >
          {teams.map(({ team }, i) => (
            <span
              key={team.answerId}
              className={clsx(
                'text-primary-500 absolute inset-y-0 w-3/4 bg-gradient-to-r from-current to-transparent',
                i ? 'right-0 -scale-x-100' : 'left-0'
              )}
              style={{ color: team.color ?? undefined }}
            />
          ))}
        </span>
        <span className="@[14rem]/preview:px-5 flex min-h-[13.5rem] flex-col justify-between gap-3 px-3 py-4">
          <span className="text-ink-700 flex items-center gap-1.5 text-xs font-semibold">
            <SportNavIcon sport={family} className="h-4 w-4 shrink-0" />
            <span className="truncate">{league}</span>
            {live && <LiveBadge />}
            <span className="bg-canvas-0 text-ink-700 group-hover:bg-primary-600 group-focus-visible:bg-primary-600 ml-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-full shadow-sm group-hover:text-white group-focus-visible:text-white motion-safe:transition-colors">
              <Arrow className="h-4 w-4" aria-hidden />
            </span>
          </span>
          {'session' in item ? (
            <span className="text-ink-900 font-semibold">{title}</span>
          ) : (
            <span className="text-ink-800 group-hover:text-ink-1000 group-focus-visible:text-ink-1000 grid gap-3 text-sm font-semibold">
              {teams.map(({ team, side }) => (
                <span
                  key={team.answerId}
                  className="@[14rem]/preview:gap-2 flex min-w-0 items-center gap-1.5"
                >
                  <span aria-hidden className="@[13rem]/preview:block hidden">
                    <TeamBadge team={team} />
                  </span>
                  <span
                    aria-hidden
                    className="bg-ink-300 @[13rem]/preview:hidden h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: team.color ?? undefined }}
                  />
                  <span className="line-clamp-2 min-w-0 break-words leading-tight">
                    {team.name}
                  </span>
                  <span className="@[16rem]/preview:flex-row @[16rem]/preview:items-center @[16rem]/preview:gap-2 ml-auto flex shrink-0 flex-col items-end text-right tabular-nums">
                    {score && <PreviewScore score={score[side]} />}
                    <span
                      className={score ? 'text-ink-700 w-9 text-xs' : undefined}
                    >
                      {formatFeedPrice(team.prob)}
                    </span>
                  </span>
                </span>
              ))}
              {item.draw && (
                <span className="text-ink-700 @[13rem]/preview:pl-10 flex justify-between gap-2 pl-4 text-xs font-medium">
                  {item.draw.label ?? 'Draw'}
                  <span className="tabular-nums">
                    {formatFeedPrice(item.draw.prob)}
                  </span>
                </span>
              )}
            </span>
          )}
          <span className="text-ink-700 text-xs tabular-nums">
            <FixtureTime item={item} />
          </span>
        </span>
      </span>
    </button>
  )
}

export function FixtureTime({
  item,
  compact,
}: {
  item: SpotlightItem
  compact?: boolean
}) {
  const { live } = eventLabel(item)
  const race = 'session' in item
  if (race && item.weekend.sessions.length > 1)
    return <>{item.weekend.sessions.length} sessions</>
  if (!race && live) {
    const clock = observedGameLabel(item)
    const hasClock = clock && clock !== 'In progress'
    const hasScore = !!gameScore(item)
    return (
      <span className="flex flex-wrap items-baseline justify-between gap-x-2 font-semibold">
        {hasClock && <span>{clock}</span>}
        {!hasScore && <span>Score unavailable</span>}
        {(hasClock || hasScore) && (
          <ScoreAge updatedTime={item.scoreUpdatedTime} />
        )}
      </span>
    )
  }
  if (live) return compact ? null : <>In progress</>
  if (!race) {
    const gameState = previewGameState(item)
    const status =
      gameState && gameState !== 'live'
        ? gameScoreLabel({ ...item, gameState }, (at) =>
            dayjs(at).format('MMM D')
          )
        : null
    if (status)
      return (
        <span className="flex flex-wrap items-baseline justify-between gap-x-2 tabular-nums">
          {status}
          {(gameState === 'suspended' || gameState === 'settling') &&
            gameScore(item) && <ScoreAge updatedTime={item.scoreUpdatedTime} />}
        </span>
      )
  }
  // Also used inline in the season panel's upcoming fixture.
  return (
    <span className="tabular-nums">
      {dayjs(item.startTime).format(compact ? 'ddd' : 'ddd, MMM D')} ·{' '}
      {!race && !item.kickoffKnown && 'Closes '}
      {formatJustTime(item.startTime).replace(':00', '')}
    </span>
  )
}

/** The whole row selects a fixture. Only the scoreboard has trade buttons. */
function FixtureSummary(props: { item: SpotlightItem; selected: boolean }) {
  const { item, selected } = props
  const { family, league, title, live } = eventLabel(item)
  const race = 'session' in item
  const score = race ? null : gameScore(item)
  return (
    <>
      {selected && (
        <span
          aria-hidden
          className="bg-primary-600 absolute inset-y-0 left-0 w-[3px]"
        />
      )}
      <span className="text-ink-600 mb-1 flex w-full items-center gap-1.5 text-xs">
        <SportNavIcon sport={family} className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate font-semibold">{league}</span>
        {live && <LiveBadge />}
        <span className="ml-auto text-right">
          <FixtureTime item={item} />
        </span>
      </span>
      {race ? (
        <span className="text-ink-900 text-sm font-semibold">{title}</span>
      ) : (
        <span className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 text-sm tabular-nums">
          <span className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2">
            {getGameDisplayTeams(item).map(({ team, side }) => (
              <span key={team.answerId} className="contents">
                <span className="text-ink-900 flex min-w-0 items-center gap-2 font-medium">
                  <span
                    aria-hidden
                    className="bg-ink-300 border-ink-500/20 h-2.5 w-2.5 shrink-0 rounded-full border"
                    style={{ backgroundColor: team.color ?? undefined }}
                  />
                  <span className="truncate">{team.name}</span>
                  {score && <PreviewScore score={score[side]} />}
                </span>
                <span className="text-ink-700 text-right text-xs font-semibold">
                  {formatFeedPrice(team.prob)}
                </span>
              </span>
            ))}
          </span>
          {item.draw && (
            <span className="border-ink-200 text-ink-600 flex flex-col items-center border-l pl-2 text-xs">
              {item.draw.label ?? 'Draw'}
              <span className="font-semibold">
                {formatFeedPrice(item.draw.prob)}
              </span>
            </span>
          )}
        </span>
      )}
    </>
  )
}

/**
 * One hero in the shared cell. Off turn it's faded out and inert: no focus,
 * no clicks, nothing read out.
 */
function SpotlightSlide(props: {
  id: string
  itemId: string
  carousel: boolean
  side?: 1 | -1
  labelledBy?: string
  active: boolean
  /** While shown, reports its own height as it changes (the phone layout). */
  onHeight?: (height: number) => void
  children: ReactNode
}) {
  const { active, labelledBy, onHeight } = props
  const node = useRef<HTMLDivElement | null>(null)
  // The installed React types predate `inert`; set it on the element.
  const setInert = useCallback(
    (el: HTMLDivElement | null) => {
      node.current = el
      el?.toggleAttribute('inert', !active)
    },
    [active]
  )
  useEffect(() => {
    const el = node.current
    if (!el || !active || !onHeight) return
    onHeight(el.offsetHeight)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => onHeight(el.offsetHeight))
    observer.observe(el)
    return () => observer.disconnect()
  }, [active, onHeight])
  return (
    <div
      ref={setInert}
      id={props.id}
      data-spotlight-id={props.itemId}
      style={props.side && slideFrame(props.side)}
      role={labelledBy ? 'tabpanel' : undefined}
      aria-roledescription={props.carousel ? 'slide' : undefined}
      aria-labelledby={labelledBy}
      aria-hidden={active ? undefined : true}
      className={clsx(
        'flex min-w-0 flex-col',
        props.carousel && 'origin-[50%_8rem]',
        labelledBy && 'col-start-1 row-start-1',
        !props.carousel &&
          'transition-opacity duration-150 ease-out motion-reduce:transition-none',
        // A hidden game's expanded props must not stretch the selected one.
        !props.carousel && !active && 'h-0 overflow-hidden',
        active ? 'relative z-[1] opacity-100' : 'pointer-events-none opacity-0'
      )}
    >
      {props.children}
    </div>
  )
}

function isFocusVisible(el: Element) {
  try {
    return el.matches(':focus-visible')
  } catch {
    // Without :focus-visible, count it: holding is the safe side.
    return true
  }
}

/** Below Tailwind's sm breakpoint. */
function useIsPhone() {
  const [phone, setPhone] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(max-width: 639px)')
    const update = () => setPhone(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return phone
}

/** Whether at least a quarter of the element is on screen. */
function useInView(ref: { current: HTMLElement | null }) {
  const [inView, setInView] = useState(true)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      ([entry]) => setInView(entry.isIntersecting),
      { threshold: 0.25 }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return inView
}

function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReduced(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return reduced
}

/**
 * Whether a mouse (or pen) is over the element, by the DOM: moving onto a
 * dialog opened from inside counts as leaving (focus covers that), and a
 * dialog closing under the pointer can't leave it stuck. Touch doesn't hover.
 */
function useMouseOver(ref: { current: HTMLElement | null }) {
  const [over, setOver] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const enter = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') setOver(true)
    }
    const leave = () => setOver(false)
    el.addEventListener('pointerenter', enter)
    el.addEventListener('pointerleave', leave)
    return () => {
      el.removeEventListener('pointerenter', enter)
      el.removeEventListener('pointerleave', leave)
    }
  }, [])
  return over
}
