import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react'
import {
  AdjustmentsIcon,
  HeartIcon,
  SearchIcon,
  TicketIcon,
  ViewGridIcon,
  ViewListIcon,
  XIcon,
} from '@heroicons/react/solid'
import clsx from 'clsx'
import dayjs from 'dayjs'
import { ReactNode, useEffect, useRef, useState } from 'react'

import { EsportsChoice, EsportsSwitch } from './esports-switch'

export type FeedFilter = 'all' | 'live' | 'liked' | 'mine'
export type FeedView = 'cards' | 'compact'

/**
 * The game board's search, filters and layout, small enough to sit at the end
 * of the tab row: a search icon that opens a field, one Filters button whose
 * popover holds what to show, the day, the sort and (on All sports) esports,
 * that page's Esports button, and the Cards / Compact switch.
 */
export function GameFeedTools(props: {
  query: string
  onQuery: (query: string) => void
  /** "Search fights": what the search looks through. */
  searchLabel: string
  /** "Search teams", "Search fighters". */
  searchPlaceholder: string
  /** The Show choices this view offers; none or one means no Show group. */
  filters: { value: FeedFilter; label: string; count?: number }[]
  filter: FeedFilter
  onFilter: (filter: FeedFilter) => void
  days: { key: string; label: string }[]
  date: string
  onDate: (date: string) => void
  showDates: boolean
  sort: string
  onSort: (sort: string) => void
  sortDisabled: boolean
  view: FeedView
  onView: (view: FeedView) => void
  onReset: () => void
  /**
   * All sports' Esports choice (useShowEsports), which gets two controls
   * here: a button after Filters and a group inside it. It's saved on the
   * device, not in the link, so it isn't counted on the Filters button and
   * Reset leaves it alone.
   */
  esports?: EsportsChoice
}) {
  const { filters, filter, date, sort, showDates, sortDisabled, esports } =
    props
  const active =
    (filters.length > 1 && filter !== 'all' ? 1 : 0) +
    (showDates && date !== 'all' ? 1 : 0) +
    (!sortDisabled && sort !== 'time' ? 1 : 0)
  return (
    <div className="flex items-center gap-1">
      <SearchToggle
        query={props.query}
        onQuery={props.onQuery}
        label={props.searchLabel}
        placeholder={props.searchPlaceholder}
      />
      <Popover className="relative">
        <PopoverButton
          aria-label={active > 0 ? `Filters, ${active} on` : 'Filters'}
          className={clsx(
            'focus-visible:ring-primary-500 flex h-9 min-w-[2.25rem] items-center justify-center gap-1 rounded-lg px-2 text-xs font-semibold outline-none focus-visible:ring-2',
            active > 0
              ? 'bg-primary-50 text-primary-700'
              : 'text-ink-600 hover:bg-canvas-100'
          )}
        >
          <AdjustmentsIcon className="h-4 w-4" />
          <span className="hidden sm:inline">Filters</span>
          {active > 0 && (
            <span className="bg-primary-600 rounded-full px-1.5 text-[10px] tabular-nums leading-4 text-white">
              {active}
            </span>
          )}
        </PopoverButton>
        <PopoverPanel
          anchor={{ to: 'bottom end', gap: 6, padding: 8 }}
          className="bg-canvas-0 border-ink-200 z-50 w-[min(20rem,calc(100vw-1rem))] rounded-lg border p-3 shadow-lg"
        >
          <div className="flex flex-col gap-3">
            {filters.length > 1 && (
              <ChipGroup
                title="Show"
                value={filter}
                onChange={props.onFilter}
                options={filters.map((f) => ({
                  key: f.value,
                  label: (
                    <>
                      {f.value === 'live' && (
                        <span className="bg-scarlet-500 h-1.5 w-1.5 rounded-full" />
                      )}
                      {f.value === 'liked' && (
                        <HeartIcon className="h-3.5 w-3.5" />
                      )}
                      {f.value === 'mine' && (
                        <TicketIcon className="h-3.5 w-3.5" />
                      )}
                      {f.label}
                      {f.count !== undefined && (
                        <span className="text-xs opacity-70">{f.count}</span>
                      )}
                    </>
                  ),
                }))}
              />
            )}
            {showDates && props.days.length > 0 && (
              <ChipGroup
                title="Day"
                value={date}
                onChange={props.onDate}
                options={[
                  { key: 'all', label: 'All dates' },
                  ...props.days.map((day) => ({
                    key: day.key,
                    label: (
                      <>
                        {day.label}
                        <span className="text-xs opacity-70">
                          {dayjs(day.key).format('MMM D')}
                        </span>
                      </>
                    ),
                  })),
                ]}
              />
            )}
            <ChipGroup
              title="Sort"
              value={sortDisabled ? 'time' : sort}
              onChange={props.onSort}
              disabled={sortDisabled}
              note={
                sortDisabled ? 'Live now runs in start-time order.' : undefined
              }
              options={[
                { key: 'time', label: 'Start time' },
                { key: 'volume', label: 'Most traded' },
              ]}
            />
            {esports && (
              <ChipGroup
                title="Esports"
                value={esports.on ? 'show' : 'hide'}
                onChange={(next) => esports.setOn(next === 'show', 'filters')}
                options={[
                  { key: 'show', label: 'Show' },
                  { key: 'hide', label: 'Hide' },
                ]}
              />
            )}
            {active > 0 && (
              <button
                type="button"
                onClick={props.onReset}
                className="text-primary-700 min-h-[32px] self-start text-sm font-medium"
              >
                Reset filters
              </button>
            )}
          </div>
        </PopoverPanel>
      </Popover>
      {esports && (
        // A phone's open search field needs the room: the button steps aside
        // for it, and Filters still has the choice.
        <EsportsSwitch
          {...esports}
          className="max-sm:peer-data-[search-open]:hidden"
        />
      )}
      <ViewSwitch view={props.view} onView={props.onView} />
    </div>
  )
}

/** Cards or the compact list: two icon buttons, the one showing pressed. */
function ViewSwitch(props: {
  view: FeedView
  onView: (view: FeedView) => void
}) {
  const { view, onView } = props
  const options = [
    { key: 'cards' as const, label: 'Cards', Icon: ViewGridIcon },
    { key: 'compact' as const, label: 'Compact list', Icon: ViewListIcon },
  ]
  return (
    <div
      role="group"
      aria-label="Layout"
      className="bg-ink-100 flex h-9 items-center rounded-lg p-0.5"
    >
      {options.map(({ key, label, Icon }) => (
        <button
          key={key}
          type="button"
          aria-pressed={view === key}
          aria-label={label}
          title={label}
          onClick={() => onView(key)}
          className={clsx(
            'focus-visible:ring-primary-500 flex h-8 w-8 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2',
            view === key
              ? 'bg-canvas-0 text-ink-900 shadow-sm'
              : 'text-ink-500 hover:text-ink-800'
          )}
        >
          <Icon className="h-4 w-4" aria-hidden />
        </button>
      ))}
    </div>
  )
}

/**
 * A search icon that opens into a field, and folds back once it's emptied and
 * left. It opens on its own when there's a search already (a shared link).
 */
export function SearchToggle(props: {
  query: string
  onQuery: (query: string) => void
  /** What's searched, for the button and the field: "Search games". */
  label: string
  placeholder: string
}) {
  const { query, onQuery, label, placeholder } = props
  const [open, setOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  // Opening the search is the click that asks for the field, so it takes focus.
  useEffect(() => {
    if (open) input.current?.focus()
  }, [open])
  const close = () => {
    onQuery('')
    setOpen(false)
  }
  // Whether a press is under way anywhere on the page, and whether the field
  // is waiting for it to end before it folds.
  const pressing = useRef(false)
  const folding = useRef(false)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const fold = () => {
      const field = input.current
      if (field && !field.value && document.activeElement !== field)
        setOpen(false)
    }
    // Which pointer is pressing: another's move isn't its release.
    let presser: number | undefined
    const pointerDown = (event: globalThis.PointerEvent) => {
      presser = event.pointerId
    }
    const down = () => {
      pressing.current = true
    }
    // After the click the press ends in, so that lands first.
    const end = () => {
      pressing.current = false
      if (!folding.current) return
      folding.current = false
      clearTimeout(timer)
      timer = setTimeout(fold)
    }
    // A press doesn't always end in a mouseup: it can turn into a drag, open
    // a context menu, or be let go in another window. And should none of
    // those say so, that pointer's next move with no button down does.
    const ends = ['mouseup', 'dragend', 'contextmenu']
    const moved = (event: globalThis.PointerEvent) => {
      if (
        pressing.current &&
        event.pointerId === presser &&
        event.buttons === 0
      )
        end()
    }
    document.addEventListener('pointerdown', pointerDown, true)
    document.addEventListener('mousedown', down, true)
    document.addEventListener('pointermove', moved, true)
    ends.forEach((type) => document.addEventListener(type, end, true))
    window.addEventListener('blur', end)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('pointerdown', pointerDown, true)
      document.removeEventListener('mousedown', down, true)
      document.removeEventListener('pointermove', moved, true)
      ends.forEach((type) => document.removeEventListener(type, end, true))
      window.removeEventListener('blur', end)
    }
  }, [])
  // Emptied and left, the field folds back. That moves whatever comes after
  // it in the row, and a press on one of those takes the focus first. So the
  // fold waits for the press to end: the control is still under the pointer
  // when its click lands.
  const leave = () => {
    if (query) return
    if (!pressing.current) return setOpen(false)
    folding.current = true
  }
  if (!open && !query)
    return (
      <button
        type="button"
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
        className="text-ink-600 hover:bg-canvas-100 focus-visible:ring-primary-500 flex h-9 w-9 items-center justify-center rounded-lg outline-none focus-visible:ring-2"
      >
        <SearchIcon className="h-4 w-4" />
      </button>
    )
  return (
    // A peer, marked open, for what comes after it in a tight row to go by.
    <div
      data-search-open
      className="border-ink-200 bg-canvas-0 focus-within:border-primary-400 focus-within:ring-primary-200 peer flex h-9 w-[min(13rem,calc(100vw-15rem))] items-center gap-1.5 rounded-lg border pl-2 focus-within:ring-2"
    >
      <SearchIcon className="text-ink-400 h-3.5 w-3.5 shrink-0" />
      <input
        ref={input}
        aria-label={label}
        placeholder={placeholder}
        enterKeyHint="search"
        value={query}
        onChange={(event) => onQuery(event.target.value)}
        onKeyDown={(event) => event.key === 'Escape' && close()}
        onBlur={leave}
        className="placeholder:text-ink-400 w-full min-w-0 border-0 bg-transparent p-0 text-base focus:outline-none focus:ring-0 sm:text-sm"
      />
      <button
        type="button"
        onClick={close}
        aria-label="Clear search"
        className="text-ink-500 flex h-9 w-8 shrink-0 items-center justify-center"
      >
        <XIcon className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

function ChipGroup<T extends string>(props: {
  title: string
  options: { key: T; label: ReactNode }[]
  value: T
  onChange: (value: T) => void
  disabled?: boolean
  note?: string
}) {
  const { title, options, value, onChange, disabled, note } = props
  return (
    <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
      <legend className="text-ink-500 mb-1.5 text-xs font-medium uppercase tracking-wide">
        {title}
      </legend>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <button
            key={o.key}
            type="button"
            disabled={disabled}
            aria-pressed={o.key === value}
            onClick={() => onChange(o.key)}
            className={clsx(
              'flex min-h-[32px] items-center gap-1.5 rounded-full px-2.5 text-sm transition-colors disabled:opacity-50',
              o.key === value
                ? 'bg-primary-100 text-primary-800 font-medium'
                : 'bg-ink-100 text-ink-700 hover:bg-ink-200'
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
      {note && <p className="text-ink-500 text-xs">{note}</p>}
    </fieldset>
  )
}
