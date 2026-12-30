import clsx from 'clsx'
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
import { RaceSessionEvent } from 'common/race-weekends'
import { ScheduleGame } from 'common/sports-schedule'
import { spotlightLabel } from 'common/sports-spotlight'
import { onTabKeyDown } from 'web/components/layout/tabs'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { SportNavIcon } from './sport-nav-icon'
import styles from './sports-spotlight.module.css'

/** How long each item has the spotlight. */
export const SPOTLIGHT_TURN_MS = 7000
/** How long a pick keeps the spotlight before the turns go on. */
export const SPOTLIGHT_PICK_HOLD_MS = 30_000

type SpotlightItem = ScheduleGame | RaceSessionEvent

/**
 * The All sports page's featured slot: a hero per sport (up to three), side
 * by side when they fit, taking turns otherwise. The carousel's segments
 * name each event and fill toward the next turn. Picking one shows it.
 * The turns wait while the mouse is over the spotlight or focus is in it
 * (a bet dialog opened from it included), for a
 * while after a pick, and while paused; under reduced motion they don't run.
 * The carousel slides share one grid cell, so it's as tall as the tallest and
 * nothing below moves. With one item it's just that hero.
 */
export function SportsSpotlight<T extends SpotlightItem>(props: {
  items: T[]
  sideBySide: boolean
  /** The item's hero, made to fill the height of the shared cell. */
  renderHero: (item: T) => ReactNode
}) {
  const { items, sideBySide, renderHero } = props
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

  const carousel = !sideBySide && items.length > 1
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
  // Scrolled out of view it waits, so the page never changes under a reader.
  const running =
    rotates && !paused && !hovered && !focused && !held && visible && inView
  // On a phone a short hero padded to the tallest one wastes a screen of
  // space, so the box takes the shown hero's height and eases between them.
  const phone = useIsPhone()
  const [phoneHeight, setPhoneHeight] = useState<number>()

  // An element removed while focused takes the focus with it, without a blur.
  const itemsKey = items.map((item) => item.id).join(',')
  useEffect(() => {
    const current = document.activeElement
    if (focused && (!current || current === document.body)) setFocused(false)
  }, [itemsKey, activeId])

  const pick = (index: number) => {
    const item = items[index]
    if (!item) return
    setActiveId(item.id)
    setHeld(true)
    clearTimeout(holdTimer.current)
    holdTimer.current = setTimeout(() => setHeld(false), SPOTLIGHT_PICK_HOLD_MS)
  }
  const advance = () => {
    const next = items[(activeIndex + 1) % items.length]
    if (next) setActiveId(next.id)
  }
  // Focus anywhere inside, a bet dialog included (React events follow
  // portals), holds the turn: someone is reading or betting. A segment
  // clicked or tapped holds it as a pick instead, and the pause button never
  // does, so pressing Play plays.
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    const target = e.target
    // Keep a focused game selected if the board narrows to a carousel.
    if (sideBySide) {
      const slide = target.closest('[data-spotlight-id]')
      const id = slide?.getAttribute('data-spotlight-id')
      if (id) setActiveId(id)
    }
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
        'flex min-w-0 flex-col gap-1.5',
        sideBySide && items.length === 2 && 'col-span-2'
      )}
    >
      {carousel && (
        <div className="@container/turns flex min-w-0 items-center gap-1">
          <div
            role="tablist"
            aria-label="Spotlight events"
            className="grid min-w-0 flex-1 auto-cols-fr grid-flow-col gap-1"
          >
            {items.map((item, index) => (
              <SpotlightTab
                key={item.id}
                item={item}
                selected={index === activeIndex}
                id={tabId(index)}
                controls={panelId(index)}
                tabRef={(el) => {
                  tabRefs.current[index] = el
                }}
                onPick={() => pick(index)}
                onKeyDown={(e) =>
                  onTabKeyDown(e, activeIndex, items.length, pick, (i) =>
                    tabRefs.current[i]?.focus()
                  )
                }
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
              className="text-ink-500 hover:bg-ink-50 hover:text-ink-1000 focus-visible:ring-primary-500 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2"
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
      <div
        className={clsx(
          'grid min-w-0 flex-1',
          sideBySide && 'auto-cols-fr grid-flow-col gap-3',
          phone && carousel && 'items-start overflow-hidden'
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
            labelledBy={carousel ? tabId(index) : undefined}
            active={!carousel || index === activeIndex}
            onHeight={phone && carousel ? setPhoneHeight : undefined}
          >
            {renderHero(item)}
          </SpotlightSlide>
        ))}
      </div>
    </div>
  )
}

/** A segment: the sport's icon, the league and the matchup, and its turn. */
function SpotlightTab(props: {
  item: SpotlightItem
  selected: boolean
  id: string
  controls: string
  tabRef: (el: HTMLButtonElement | null) => void
  onPick: () => void
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void
  /** The bar that fills over the turn, shown while selected. */
  progress: ReactNode
}) {
  const { item, selected, progress } = props
  const { family, league, title, live } = spotlightLabel(item)
  return (
    <button
      type="button"
      role="tab"
      data-spotlight-tab
      ref={props.tabRef}
      id={props.id}
      aria-selected={selected}
      aria-controls={props.controls}
      tabIndex={selected ? 0 : -1}
      onClick={props.onPick}
      onKeyDown={props.onKeyDown}
      className={clsx(
        '@[28rem]/turns:px-3 relative flex min-h-[48px] min-w-0 flex-col justify-center rounded-lg px-2 pb-2.5 pt-1.5 text-left transition-colors',
        'focus-visible:ring-primary-500 focus-visible:outline-none focus-visible:ring-2',
        selected
          ? 'bg-primary-50 ring-primary-200 text-ink-1000 ring-1 ring-inset'
          : 'text-ink-600 hover:bg-ink-50 hover:text-ink-1000'
      )}
    >
      <span
        className={clsx(
          '@[28rem]/turns:gap-1.5 flex min-w-0 items-center gap-1 text-[11px] font-semibold uppercase leading-4 tracking-wide',
          selected ? 'text-primary-700' : 'text-ink-500'
        )}
      >
        <SportNavIcon sport={family} className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{league}</span>
        {live && (
          <span className="text-scarlet-600 ml-auto flex shrink-0 items-center gap-1 pl-0.5">
            <span
              aria-hidden
              className="bg-scarlet-500 h-1.5 w-1.5 rounded-full motion-safe:animate-pulse"
            />
            <span className="@[28rem]/turns:not-sr-only sr-only">Live</span>
          </span>
        )}
      </span>
      <span className="@[28rem]/turns:text-sm truncate text-[13px] font-semibold leading-5">
        {title}
      </span>
      <span
        aria-hidden
        className="bg-ink-200 @[28rem]/turns:inset-x-3 absolute inset-x-2 bottom-1 h-[3px] overflow-hidden rounded-full"
      >
        {selected && progress}
      </span>
    </button>
  )
}

/**
 * One hero in the shared cell. Off turn it's faded out and inert: no focus,
 * no clicks, nothing read out.
 */
function SpotlightSlide(props: {
  id: string
  itemId: string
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
      role={labelledBy ? 'tabpanel' : undefined}
      aria-roledescription={labelledBy ? 'slide' : undefined}
      aria-labelledby={labelledBy}
      aria-hidden={active ? undefined : true}
      className={clsx(
        'flex min-w-0 flex-col',
        labelledBy &&
          'col-start-1 row-start-1 transition-opacity duration-500 ease-out motion-reduce:transition-none',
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
