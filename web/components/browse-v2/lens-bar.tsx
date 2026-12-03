import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react'
import {
  AdjustmentsIcon,
  CheckIcon,
  ViewGridIcon,
  ViewListIcon,
} from '@heroicons/react/outline'
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from '@heroicons/react/solid'
import clsx from 'clsx'
import { APIParams } from 'common/api/schema'
import { SEARCH_TOPICS_TO_SUBTOPICS } from 'common/topics'
import { removeEmojis } from 'common/util/string'
import Link from 'next/link'
import { ReactNode, useEffect, useRef, useState } from 'react'

import { track } from 'web/lib/service/analytics'
import type { HouseMarketFilters } from './house-markets'

type Params = APIParams<'search-markets-full'>
export type Sort = NonNullable<Params['sort']>
export type Filter = NonNullable<Params['filter']>
export type ContractType = NonNullable<Params['contractType']>
export type BrowseLayout = 'cards' | 'list'

export type Lens = 'for-you' | 'best' | 'hot' | 'new' | 'close-date' | MoreSort
type MoreSort =
  | 'random'
  | 'least-active'
  | 'liquidity'
  | 'most-popular'
  | '24-hour-vol'
  | 'daily-score'

// For you leads when signed in, followed by Best, Hot, New and Closing soon.
export const MAIN_LENSES: {
  key: Lens
  label: string
  sort: Sort
  signedInOnly?: boolean
}[] = [
  { key: 'for-you', label: 'For you', sort: 'score', signedInOnly: true },
  { key: 'best', label: 'Best', sort: 'score' },
  { key: 'hot', label: 'Hot', sort: 'freshness-score' },
  { key: 'new', label: 'New', sort: 'newest' },
  { key: 'close-date', label: 'Closing soon', sort: 'close-date' },
]

// More starts with Random and Least active, then liquidity, traders, volume and movement.
export const MORE_SORTS: { key: MoreSort; label: string }[] = [
  { key: 'random', label: 'Random' },
  { key: 'least-active', label: 'Least active' },
  { key: 'liquidity', label: 'Liquidity' },
  { key: 'most-popular', label: 'Most traders' },
  { key: '24-hour-vol', label: '24h volume' },
  { key: 'daily-score', label: 'Moving today' },
]

export const sortForLens = (lens: Lens): Sort =>
  MAIN_LENSES.find((l) => l.key === lens)?.sort ?? (lens as MoreSort)

// Status options, ordered by how often each was picked on the old page.
export const STATUSES: { key: Filter; label: string }[] = [
  { key: 'open', label: 'Open' },
  { key: 'closing-week', label: 'Closing this week' },
  { key: 'closing-month', label: 'Closing this month' },
  { key: 'closing-90-days', label: 'Closing in 90 days' },
  { key: 'all', label: 'Any status' },
  { key: 'closed', label: 'Closed' },
  { key: 'resolved', label: 'Resolved' },
]

// Minimum liquidity was picked more often than any market type.
export const LIQUIDITY_TIERS: { key: number | undefined; label: string }[] = [
  { key: undefined, label: 'Any' },
  { key: 1000, label: 'Ṁ1k+' },
  { key: 10000, label: 'Ṁ10k+' },
  { key: 100000, label: 'Ṁ100k+' },
]

export const CONTRACT_TYPES: { key: ContractType; label: string }[] = [
  { key: 'ALL', label: 'Any' },
  { key: 'BINARY', label: 'Yes/No' },
  { key: 'MULTIPLE_CHOICE', label: 'Multiple choice' },
  { key: 'PERP', label: 'Perps' },
  { key: 'POLL', label: 'Polls' },
]

export type BrowseFilters = HouseMarketFilters & {
  status: Filter
  liquidity: number | undefined
  contractType: ContractType
}

export const DEFAULT_FILTERS: BrowseFilters = {
  status: 'open',
  liquidity: undefined,
  contractType: 'ALL',
  hideManifoldSports: false,
  hideManifoldPolitics: false,
}

// Only a direct choice or a reset writes the device preferences.
export type FilterChoice = keyof HouseMarketFilters | 'reset'
type OnFilters = (filters: BrowseFilters, choice?: FilterChoice) => void
const VISIBILITY_OPTIONS = [
  { key: false, label: 'Show' },
  { key: true, label: 'Hide' },
]

// Many people follow dozens of topics; the menu shows the first dozen and
// links to the full list.
const MAX_FOLLOWED_IN_MENU = 12

export type TopicChoice = {
  key: string
  label: string
  gids?: string
  topicSlug?: string
}
export const ALL_TOPICS: TopicChoice = { key: 'all', label: 'All topics' }
export const FOLLOWED_TOPICS: TopicChoice = {
  key: 'followed',
  label: 'Followed topics',
  topicSlug: 'followed',
}
export const CATEGORY_TOPICS: TopicChoice[] = Object.entries(
  SEARCH_TOPICS_TO_SUBTOPICS
).map(([name, subtopics]) => ({
  key: `cat:${removeEmojis(name).trim()}`,
  label: removeEmojis(name).trim(),
  gids: subtopics.flatMap((s) => s.groupIds).join(','),
}))

export function LensBar(props: {
  lens: Lens
  onLens: (lens: Lens) => void
  signedIn: boolean
  topic: TopicChoice
  followedTopics: TopicChoice[]
  onTopic: (topic: TopicChoice) => void
  filters: BrowseFilters
  onFilters: OnFilters
  layout: BrowseLayout
  onLayout: (layout: BrowseLayout) => void
  onYourTopics: () => void
  searching: boolean
  searchTabs?: ReactNode
  showMarketFilters?: boolean
}) {
  const {
    lens,
    onLens,
    signedIn,
    topic,
    followedTopics,
    onTopic,
    filters,
    onFilters,
    layout,
    onLayout,
    onYourTopics,
    searching,
    searchTabs,
    showMarketFilters = true,
  } = props
  const lenses = MAIN_LENSES.filter((l) => signedIn || !l.signedInOnly)
  const moreActive = MORE_SORTS.find((s) => s.key === lens)

  return (
    // Compact controls fit ordinary widths. Only the filters scroll when
    // necessary; the layout switch always stays within reach.
    <div className="flex min-w-0 items-center gap-1">
      <ScrollableFilters>
        {searchTabs ?? (
          <div
            role="group"
            aria-label="Sort markets"
            className={clsx(
              'flex shrink-0 items-center gap-0.5',
              searching && 'opacity-50'
            )}
          >
            {lenses.map((l) => {
              const selected = l.key === lens && !searching
              return (
                <button
                  key={l.key}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onLens(l.key)}
                  className={clsx(
                    'shrink-0 whitespace-nowrap rounded-full px-2 py-1 text-xs font-medium transition-colors',
                    selected
                      ? 'bg-ink-900 text-canvas-0'
                      : 'text-ink-600 hover:bg-ink-100 hover:text-ink-900'
                  )}
                >
                  {l.label}
                </button>
              )
            })}
            <MenuPopover
              label={
                <span
                  className={clsx(
                    'flex items-center gap-0.5 whitespace-nowrap rounded-full px-2 py-1 text-xs font-medium transition-colors',
                    moreActive && !searching
                      ? 'bg-ink-900 text-canvas-0'
                      : 'text-ink-600 hover:bg-ink-100 hover:text-ink-900'
                  )}
                >
                  {moreActive ? moreActive.label : 'More'}
                  <ChevronDownIcon className="h-3 w-3" />
                </span>
              }
              panelClass="w-56 p-1"
            >
              {(close) =>
                MORE_SORTS.map((s) => (
                  <MenuOption
                    key={s.key}
                    selected={s.key === lens}
                    onClick={() => {
                      onLens(s.key)
                      close()
                    }}
                  >
                    {s.label}
                  </MenuOption>
                ))
              }
            </MenuPopover>
          </div>
        )}

        {showMarketFilters && (
          <>
            <span className="bg-ink-200 mx-0.5 h-5 w-px shrink-0 lg:hidden" />
            <div className="ml-auto flex shrink-0 items-center gap-1">
              <MenuPopover
                label={<Pill active={topic.key !== 'all'}>{topic.label}</Pill>}
                panelClass="w-64 max-h-[60vh] overflow-y-auto p-1"
              >
                {(close) => (
                  <>
                    {[ALL_TOPICS, ...(signedIn ? [FOLLOWED_TOPICS] : [])].map(
                      (t) => (
                        <MenuOption
                          key={t.key}
                          selected={t.key === topic.key}
                          onClick={() => {
                            onTopic(t)
                            close()
                          }}
                        >
                          {t.label}
                        </MenuOption>
                      )
                    )}
                    {followedTopics.length > 0 && (
                      <MenuHeading>Topics you follow</MenuHeading>
                    )}
                    {followedTopics.slice(0, MAX_FOLLOWED_IN_MENU).map((t) => (
                      <MenuOption
                        key={t.key}
                        selected={t.key === topic.key}
                        onClick={() => {
                          onTopic(t)
                          close()
                        }}
                      >
                        {t.label}
                      </MenuOption>
                    ))}
                    {followedTopics.length > MAX_FOLLOWED_IN_MENU && (
                      <MenuOption
                        selected={false}
                        onClick={() => {
                          close()
                          onYourTopics()
                        }}
                      >
                        <span className="text-ink-500">
                          All {followedTopics.length} followed topics…
                        </span>
                      </MenuOption>
                    )}
                    <MenuHeading>Categories</MenuHeading>
                    {CATEGORY_TOPICS.map((t) => (
                      <MenuOption
                        key={t.key}
                        selected={t.key === topic.key}
                        onClick={() => {
                          onTopic(t)
                          close()
                        }}
                      >
                        {t.label}
                      </MenuOption>
                    ))}
                    <div className="border-ink-200 mt-1 border-t pt-1">
                      <MenuOption
                        selected={false}
                        onClick={() => {
                          close()
                          onYourTopics()
                        }}
                      >
                        <span className="text-primary-700">
                          Follow or hide topics…
                        </span>
                      </MenuOption>
                    </div>
                  </>
                )}
              </MenuPopover>

              <FiltersPopover filters={filters} onFilters={onFilters} />

              {/* On narrow screens this lives in the topic menu instead: as a
            bare icon it read as another filter. */}
              <button
                type="button"
                onClick={onYourTopics}
                className="border-ink-300 text-ink-700 hover:border-ink-400 hidden shrink-0 items-center gap-1 rounded-full border px-2 py-1 text-xs font-medium xl:flex"
                title="Review the topics you follow and hide"
              >
                <AdjustmentsIcon className="h-3 w-3" />
                Your topics
              </button>
            </div>
          </>
        )}
      </ScrollableFilters>
      {showMarketFilters && (
        <div
          className="border-ink-200 hidden shrink-0 rounded-lg border p-0.5 sm:flex"
          role="group"
          aria-label="Market layout"
        >
          {(
            [
              { value: 'cards', label: 'Card view', Icon: ViewGridIcon },
              { value: 'list', label: 'List view', Icon: ViewListIcon },
            ] as const
          ).map(({ value, label, Icon }) => (
            <button
              key={value}
              type="button"
              aria-label={label}
              title={label}
              aria-pressed={layout === value}
              onClick={() => onLayout(value)}
              className={clsx(
                'flex h-6 w-6 items-center justify-center rounded-md',
                layout === value
                  ? 'bg-primary-50 text-primary-700'
                  : 'text-ink-400 hover:bg-canvas-100'
              )}
            >
              <Icon className="h-4 w-4" />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

const HUB_LINKS = [
  { destination: 'sports', label: 'Sports' },
  { destination: 'election', label: 'Elections' },
  { destination: 'perps', label: 'Perps' },
  { destination: 'explore', label: 'Explore' },
]

const topicPillClass = (selected: boolean) =>
  clsx(
    'shrink-0 whitespace-nowrap rounded-full border px-2 py-1 text-xs font-medium',
    selected
      ? 'border-primary-400 bg-primary-50 text-primary-700'
      : 'border-ink-300 text-ink-700 hover:border-ink-400'
  )

export function TopicPills(props: {
  topic: TopicChoice
  onTopic: (topic: TopicChoice) => void
}) {
  // Scrolls like the sort row: no scrollbar, arrows for mouse users.
  return (
    <div className="flex px-2 lg:px-0">
      <ScrollableFilters>
        <div
          role="group"
          aria-label="Browse hubs and topics"
          className="flex gap-1"
        >
          {HUB_LINKS.map(({ destination, label }) => (
            <Link
              key={destination}
              href={`/${destination}`}
              className={topicPillClass(false)}
              onClick={() =>
                track('click browse hub card', {
                  destination,
                  placement: 'pill',
                })
              }
            >
              {label}
            </Link>
          ))}
          {CATEGORY_TOPICS.map((topic) => {
            const selected = topic.key === props.topic.key
            return (
              <button
                type="button"
                key={topic.key}
                aria-pressed={selected}
                className={topicPillClass(selected)}
                onClick={() => props.onTopic(selected ? ALL_TOPICS : topic)}
              >
                {/* The Sports hub link sits in the same row, as on Classic. */}
                {topic.label === 'Sports' ? 'Sports topics' : topic.label}
              </button>
            )
          })}
        </div>
      </ScrollableFilters>
    </div>
  )
}

function ScrollableFilters(props: { children: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ left: false, right: false })

  useEffect(() => {
    const scroller = scrollRef.current
    const content = contentRef.current
    if (!scroller || !content) return
    const measure = () => {
      const { scrollLeft, scrollWidth, clientWidth } = scroller
      setEdges({
        left: scrollLeft > 1,
        right: scrollWidth - clientWidth - scrollLeft > 1,
      })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    observer.observe(content)
    scroller.addEventListener('scroll', measure, { passive: true })
    measure()
    return () => {
      observer.disconnect()
      scroller.removeEventListener('scroll', measure)
    }
  }, [])

  const scroll = (direction: number) => {
    const scroller = scrollRef.current
    scroller?.scrollBy({
      left: direction * Math.max(120, scroller.clientWidth * 0.75),
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'auto'
        : 'smooth',
    })
  }

  return (
    <div className="group/filter-scroll relative min-w-0 flex-1">
      <div ref={scrollRef} className="overflow-x-auto [scrollbar-width:none]">
        <div
          ref={contentRef}
          className="flex w-max min-w-full items-center gap-1 py-0.5"
        >
          {props.children}
        </div>
      </div>
      {(['left', 'right'] as const).map((side) => {
        if (!edges[side]) return null
        const Icon = side === 'left' ? ChevronLeftIcon : ChevronRightIcon
        return (
          <button
            key={side}
            type="button"
            aria-label={`Scroll filters ${side}`}
            onClick={() => scroll(side === 'left' ? -1 : 1)}
            className={clsx(
              'bg-canvas-0 border-ink-200 text-ink-700 hover:bg-ink-100 absolute top-1/2 z-10 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border shadow transition-opacity focus-visible:opacity-100 group-focus-within/filter-scroll:opacity-100 group-hover/filter-scroll:opacity-100 [@media(hover:hover)]:opacity-0',
              side === 'left' ? 'left-0' : 'right-0'
            )}
          >
            <Icon className="h-4 w-4" />
          </button>
        )
      })}
    </div>
  )
}

function FiltersPopover(props: {
  filters: BrowseFilters
  onFilters: OnFilters
}) {
  const { filters, onFilters } = props
  const active =
    (filters.status !== DEFAULT_FILTERS.status ? 1 : 0) +
    (filters.liquidity !== undefined ? 1 : 0) +
    (filters.contractType !== 'ALL' ? 1 : 0) +
    Number(filters.hideManifoldSports) +
    Number(filters.hideManifoldPolitics)
  const statusLabel =
    STATUSES.find((s) => s.key === filters.status)?.label ?? 'Open'
  return (
    <MenuPopover
      label={
        <Pill active={active > 0}>
          {active === 1 && filters.status !== DEFAULT_FILTERS.status
            ? statusLabel
            : active > 0
            ? `Filters · ${active}`
            : statusLabel}
        </Pill>
      }
      panelClass="w-80 p-3"
    >
      {() => (
        <div className="flex flex-col gap-3">
          <ChipGroup
            title="Status"
            options={STATUSES}
            value={filters.status}
            onChange={(status) => onFilters({ ...filters, status })}
          />
          <ChipGroup
            title="Minimum liquidity"
            options={LIQUIDITY_TIERS}
            value={filters.liquidity}
            onChange={(liquidity) => onFilters({ ...filters, liquidity })}
          />
          <ChipGroup
            title="Market type"
            options={CONTRACT_TYPES}
            value={filters.contractType}
            onChange={(contractType) => onFilters({ ...filters, contractType })}
          />
          <ChipGroup
            title="Manifold sports markets"
            options={VISIBILITY_OPTIONS}
            value={filters.hideManifoldSports}
            onChange={(hideManifoldSports) =>
              onFilters(
                { ...filters, hideManifoldSports },
                'hideManifoldSports'
              )
            }
          />
          <ChipGroup
            title="Manifold politics markets"
            options={VISIBILITY_OPTIONS}
            value={filters.hideManifoldPolitics}
            onChange={(hideManifoldPolitics) =>
              onFilters(
                { ...filters, hideManifoldPolitics },
                'hideManifoldPolitics'
              )
            }
          />
          {active > 0 && (
            <button
              type="button"
              onClick={() => onFilters(DEFAULT_FILTERS, 'reset')}
              className="text-primary-700 self-start text-sm font-medium"
            >
              Reset filters
            </button>
          )}
        </div>
      )}
    </MenuPopover>
  )
}

function ChipGroup<T>(props: {
  title: string
  options: { key: T; label: string }[]
  value: T
  onChange: (value: T) => void
}) {
  const { title, options, value, onChange } = props
  return (
    <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
      <legend className="text-ink-500 mb-1.5 text-xs font-medium uppercase tracking-wide">
        {title}
      </legend>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <button
            key={String(o.key)}
            type="button"
            aria-pressed={o.key === value}
            onClick={() => onChange(o.key)}
            className={clsx(
              'rounded-full px-2.5 py-1 text-sm transition-colors',
              o.key === value
                ? 'bg-primary-100 text-primary-800 font-medium'
                : 'bg-ink-100 text-ink-700 hover:bg-ink-200'
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
    </fieldset>
  )
}

function MenuPopover(props: {
  label: ReactNode
  panelClass?: string
  children: (close: () => void) => ReactNode
}) {
  const { label, panelClass, children } = props
  return (
    <Popover className="relative shrink-0">
      {({ close }) => (
        <>
          <PopoverButton className="focus-visible:ring-primary-500 rounded-full outline-none focus-visible:ring-2">
            {label}
          </PopoverButton>
          <PopoverPanel
            anchor={{ to: 'bottom start', gap: 6, padding: 8 }}
            className={clsx(
              'bg-canvas-0 border-ink-200 z-50 rounded-lg border shadow-lg',
              panelClass
            )}
          >
            {children(close)}
          </PopoverPanel>
        </>
      )}
    </Popover>
  )
}

function MenuHeading(props: { children: ReactNode }) {
  return (
    <div className="text-ink-500 px-2 pb-1 pt-2 text-xs font-medium uppercase tracking-wide">
      {props.children}
    </div>
  )
}

function MenuOption(props: {
  selected: boolean
  onClick: () => void
  children: ReactNode
}) {
  const { selected, onClick, children } = props
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={clsx(
        'hover:bg-ink-100 flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm',
        selected ? 'text-ink-1000 font-medium' : 'text-ink-700'
      )}
    >
      <span className="truncate">{children}</span>
      {selected && <CheckIcon className="text-primary-600 h-4 w-4 shrink-0" />}
    </button>
  )
}

function Pill(props: { active: boolean; children: ReactNode }) {
  const { active, children } = props
  return (
    <span
      className={clsx(
        'flex items-center gap-0.5 whitespace-nowrap rounded-full border px-2 py-1 text-xs font-medium',
        active
          ? 'border-primary-400 bg-primary-50 text-primary-700'
          : 'border-ink-300 text-ink-700 hover:border-ink-400'
      )}
    >
      <span className="max-w-[9rem] truncate">{children}</span>
      <ChevronDownIcon className="h-3 w-3 shrink-0" />
    </span>
  )
}
