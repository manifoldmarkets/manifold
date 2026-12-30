import {
  ExternalLinkIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  XIcon,
} from '@heroicons/react/outline'
import clsx from 'clsx'
import { ReactNode, useEffect, useRef, useState } from 'react'
import type { Source } from './public-feed'
export const hubs = [
  { name: 'Sports', path: '/sports', label: 'Live scores' },
  { name: 'US Politics', path: '/election', label: 'Election map' },
  { name: 'AI', path: '/ai', label: 'Forecasts' },
  { name: 'Perps', path: '/perps', label: 'Live charts' },
]
function HubLinks({ source }: { source: Source }) {
  const host =
    source === 'dev'
      ? 'https://dev.manifold.markets'
      : 'https://manifold.markets'
  return (
    <>
      {hubs.map((h) => (
        <a
          key={h.path}
          href={host + h.path}
          target="_blank"
          rel="noopener noreferrer"
          className="hover:bg-primary-50 text-primary-700 flex h-10 shrink-0 flex-col items-start justify-center rounded-lg px-2 text-[13px] font-semibold leading-4"
        >
          <span>
            {h.name}{' '}
            <ExternalLinkIcon className="inline-block h-3 w-3" aria-hidden />
          </span>
          <span className="text-ink-600 text-[11px] font-medium leading-3">
            {h.label}
          </span>
          <span className="sr-only">Interactive page, opens in a new tab</span>
        </a>
      ))}
    </>
  )
}
export function TopicBar({
  items,
  source,
  topic,
  choose,
  home,
  names,
  manage,
}: {
  items?: { tags: string[] }[]
  source?: Source
  topic: string
  choose: (value: string) => void
  home: boolean
  names?: string[]
  manage?: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const rail = useRef<HTMLDivElement>(null)
  const all = useRef<HTMLButtonElement>(null)
  const previous = useRef<HTMLButtonElement>(null)
  const [canGoBack, setCanGoBack] = useState(false)
  const [atEnd, setAtEnd] = useState(false)
  useEffect(() => {
    const row = rail.current
    if (!row) return
    const measure = () => {
      const start = row.scrollLeft <= 1
      if (start && previous.current === document.activeElement)
        all.current?.focus({ preventScroll: true })
      setCanGoBack(!start)
      setAtEnd(row.scrollLeft + row.clientWidth >= row.scrollWidth - 1)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    row.addEventListener('scroll', measure, { passive: true })
    measure()
    return () => {
      row.removeEventListener('scroll', measure)
      observer.disconnect()
    }
  }, [topic, names])
  const scroll = (direction: -1 | 1) => {
    const row = rail.current
    if (!row) return
    // Use a whole topic as the left edge after an arrow press. Native
    // scrolling stays free, including when using a trackpad or swiping.
    const width =
      row.clientWidth +
      (previous.current ? previous.current.offsetWidth + 4 : 0)
    const target = row.scrollLeft + direction * width * 0.7
    const offsets = Array.from(row.children)
      .filter((el): el is HTMLElement => el instanceof HTMLElement)
      .map((el) => el.offsetLeft)
      .filter((x) => direction * (x - row.scrollLeft) > 1)
    const left = offsets.sort(
      (a, b) => Math.abs(target - a) - Math.abs(target - b)
    )[0]
    row.scrollTo({
      left: left ?? target,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'auto'
        : 'smooth',
    })
  }
  const compact = !!source
  const list = ['', ...(names ?? [])]
  const hub = (name: string) => !!source && hubs.some((h) => h.name === name)
  const railTopics = source
    ? list.filter((n) => n && (!hub(n) || n === topic))
    : list
  const label = (name: string) =>
    name || (compact ? 'All' : home ? 'Trending' : 'All markets')
  useEffect(() => {
    const row = rail.current
    const active = row?.querySelector<HTMLButtonElement>(
      'button[aria-pressed=true]'
    )
    if (row && !topic) row.scrollLeft = 0
    if (row && active && topic) {
      if (
        active.offsetLeft < row.scrollLeft ||
        active.offsetLeft + active.offsetWidth >
          row.scrollLeft + row.clientWidth
      )
        row.scrollLeft =
          active.offsetLeft - (row.clientWidth - active.offsetWidth) / 2
    }
  }, [topic, home])
  return (
    <nav
      aria-label="Topics"
      className={clsx(
        'flex min-w-0 items-center gap-1',
        compact ? 'h-11' : 'py-2 sm:py-3'
      )}
    >
      {source && (
        <button
          ref={all}
          aria-pressed={!topic && !home}
          className={clsx(
            'h-9 shrink-0 rounded-full px-2.5 text-[13px] font-semibold',
            !topic && !home
              ? 'bg-primary-50 text-primary-700'
              : 'text-ink-800 hover:bg-canvas-50'
          )}
          onClick={() => {
            if (rail.current) rail.current.scrollLeft = 0
            choose('')
          }}
        >
          All
        </button>
      )}
      {canGoBack && (
        <button
          ref={previous}
          type="button"
          aria-label="Scroll topics left"
          className="border-ink-200 text-ink-800 hover:bg-canvas-50 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border"
          onClick={() => scroll(-1)}
        >
          <ChevronLeftIcon className="h-4 w-4" aria-hidden />
        </button>
      )}
      <div
        ref={rail}
        className="scrollbar-hide relative flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pr-6 [mask-image:linear-gradient(to_right,black_calc(100%-24px),transparent)]"
      >
        {source && <HubLinks source={source} />}
        {railTopics.map((name) => (
          <button
            key={name}
            aria-pressed={topic === name}
            onClick={() => choose(topic === name ? '' : name)}
            className={clsx(
              'focus-visible:ring-primary-500 shrink-0 rounded-full font-semibold focus-visible:ring-2 focus-visible:ring-inset',
              compact
                ? 'h-8 px-2.5 text-[13px] sm:h-7'
                : 'h-11 px-3 text-sm sm:px-4',
              topic === name
                ? compact
                  ? 'bg-primary-50 text-primary-700'
                  : 'bg-ink-900 text-canvas-0'
                : 'text-ink-700 hover:bg-canvas-50'
            )}
          >
            {label(name)}
            {hub(name) && ' markets'}
          </button>
        ))}
      </div>
      <button
        type="button"
        aria-label="Scroll topics right"
        disabled={atEnd}
        className={clsx(
          'text-ink-800 hover:bg-canvas-50 border-ink-200 hidden shrink-0 items-center justify-center rounded-full border disabled:invisible min-[375px]:flex',
          compact ? 'h-8 w-8' : 'h-11 w-11'
        )}
        onClick={() => scroll(1)}
      >
        <ChevronRightIcon className="h-4 w-4" aria-hidden />
      </button>
      <button
        aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}
        className={clsx(
          'border-ink-200 text-ink-800 hover:bg-canvas-50 flex shrink-0 items-center gap-1 rounded-full font-semibold',
          compact ? 'h-8 px-1 text-xs' : 'h-11 border px-3 text-sm'
        )}
      >
        <span className="hidden sm:inline">All</span> Topics{' '}
        <ChevronDownIcon className="h-4 w-4" aria-hidden />
      </button>
      <dialog
        ref={dialog}
        aria-labelledby="topics-title"
        className="bg-canvas-0 text-ink-900 m-auto w-11/12 max-w-lg rounded-2xl p-4 backdrop:bg-black/40"
      >
        <div className="mb-2 flex items-center justify-between">
          <h2 id="topics-title" className="text-xl font-bold">
            All topics
          </h2>
          <button
            onClick={() => dialog.current?.close()}
            aria-label="Close topics"
            className="p-3"
          >
            <XIcon className="h-5 w-5" aria-hidden />
          </button>
        </div>
        {source && (
          <>
            <h3 className="my-2 text-sm font-bold">Interactive pages</h3>
            <div className="grid grid-cols-2 gap-1">
              <HubLinks source={source} />
            </div>
          </>
        )}
        {manage}
        {source && <h3 className="my-2 text-sm font-bold">Filter markets</h3>}
        <div className="grid grid-cols-2 gap-1">
          {list.map((name) => (
            <button
              key={name}
              className={clsx(
                'hover:bg-primary-50 flex min-h-[44px] flex-wrap items-center justify-between gap-1 rounded-lg px-2 text-left text-sm font-semibold',
                name === topic && 'bg-primary-50 text-primary-700'
              )}
              onClick={() => {
                dialog.current?.close()
                choose(name)
              }}
            >
              {label(name)}
              {hub(name) && ' markets'}
              {items && (
                <span className="text-ink-600 text-xs">
                  {
                    items.filter((item) => !name || item.tags.includes(name))
                      .length
                  }
                </span>
              )}
            </button>
          ))}
        </div>
      </dialog>
    </nav>
  )
}
