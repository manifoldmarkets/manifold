import Link from 'next/link'
import {
  AdjustmentsIcon,
  BookmarkIcon,
  CheckIcon,
  ChevronDownIcon,
  SearchIcon,
  ViewGridIcon,
  ViewListIcon,
  XIcon,
} from '@heroicons/react/outline'
import { FireIcon } from '@heroicons/react/solid'
import { GiTwoCoins } from 'react-icons/gi'
import clsx from 'clsx'
import { ReactNode, useEffect, useRef, useState } from 'react'
import {
  BrowseFilters,
  CONTRACT_TYPES,
  DEFAULT_FILTERS,
  Lens,
  LIQUIDITY_TIERS,
  MAIN_LENSES,
  MORE_SORTS,
  STATUSES,
} from '../browse-v2/lens-bar'
import { ManifoldLogo } from '../nav/manifold-logo'
import { channelNames, Source } from './public-feed'

export const tool =
  'text-ink-700 hover:bg-canvas-50 flex h-9 min-w-[32px] shrink-0 items-center justify-center rounded-lg text-xs font-semibold sm:h-8'
const active = '!bg-primary-50 !text-primary-700'
export const primary =
  'bg-primary-700 text-white dark:bg-indigo-600 rounded-lg px-4 py-2.5 text-sm font-semibold hover:brightness-110'
export function Sheet({
  title,
  children,
  close,
}: {
  title: string
  children: ReactNode
  close: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const panel = ref.current
    const previous = document.activeElement
    panel?.showModal()
    return () => {
      if (previous instanceof HTMLElement)
        previous.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onClose={close}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) e.currentTarget.close()
      }}
      className="bg-canvas-0 text-ink-900 backdrop:bg-black/35 fixed inset-0 m-auto max-h-[88dvh] w-[calc(100%-1rem)] max-w-md overflow-y-auto overscroll-contain rounded-2xl p-0 shadow-xl"
    >
      <div className="px-4 pb-4 [overflow-wrap:anywhere]">
        <div className="bg-canvas-0 sticky top-0 z-10 flex min-h-[52px] items-center justify-between gap-3">
          <h2 className="text-base font-bold">{title}</h2>
          <button
            className={tool}
            aria-label="Close"
            onClick={(e) => e.currentTarget.closest('dialog')?.close()}
          >
            <XIcon className="h-5 w-5" aria-hidden />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}

// The preview account is illustrative. It never reads a visitor's portfolio.
const demoStats = [
  { label: 'Net worth', value: 'Ṁ8,740' },
  { label: 'Today', value: '+Ṁ32' },
  { label: 'Balance', value: 'Ṁ2,450' },
  {
    label: 'Streak',
    value: '12',
    icon: <FireIcon aria-hidden className="h-4 w-4 text-orange-500" />,
  },
  {
    label: 'Loan',
    value: 'Ṁ120',
    icon: <GiTwoCoins aria-hidden className="h-4 w-4 text-amber-600" />,
  },
  { label: 'League', value: 'Silver' },
]
export function AccountSummary({ inline = false }: { inline?: boolean }) {
  return (
    <dl
      aria-label="Demo account summary"
      className={clsx(
        'bg-canvas-0 sticky top-0 z-20 flex h-12 items-center justify-between gap-1 whitespace-nowrap tabular-nums sm:justify-around',
        inline && 'lg:static lg:order-2 lg:gap-2 xl:gap-3'
      )}
    >
      {demoStats.map(({ label, value, icon }) => (
        <div key={label}>
          <dt className="text-ink-600 text-[10px] font-medium leading-4 min-[375px]:text-[11px]">
            {label}
          </dt>
          <dd
            className={clsx(
              'flex items-center leading-5 min-[375px]:gap-0.5',
              label === 'Today' ? 'text-teal-700' : 'text-ink-1000',
              label === 'Net worth'
                ? 'text-sm font-bold min-[375px]:text-base'
                : 'text-xs font-semibold min-[375px]:text-sm'
            )}
          >
            {icon && (
              <span
                className={label === 'Loan' ? 'hidden min-[375px]:inline' : ''}
              >
                {icon}
              </span>
            )}
            {value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function CompactHeader({
  home,
  navigate,
  source,
  member,
  term,
  search,
  refresh,
  busy,
}: {
  source: Source
  member: boolean
  home: boolean
  navigate: (view: 'home' | 'browse') => void
  term: string
  search: (q: string) => void
  refresh: () => void
  busy: boolean
}) {
  const [show, setShow] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const other = source === 'dev' ? 'public' : 'dev'
  const url = (src: Source, asMember: boolean) =>
    '/lab/preview/browse?source=' +
    src +
    '&demo=' +
    (asMember ? 'member' : 'guest') +
    (home ? '&view=home' : '')
  return (
    <header className="contents">
      <div className="flex min-h-[36px] items-center gap-3 lg:min-h-[30px]">
        <div className="lg:hidden">
          <ManifoldLogo
            className="!px-0"
            href={url(source, member) + (home ? '' : '&view=home')}
          />
        </div>
        <button
          onClick={() => navigate(home ? 'browse' : 'home')}
          aria-label={home ? 'Browse' : 'Home'}
          className="text-primary-700 hidden items-center gap-1 text-xs font-medium hover:underline lg:inline-flex"
        >
          {home ? 'Browse markets →' : 'Home'}
        </button>
        <a
          className="text-primary-700 ml-auto py-1 text-xs font-medium hover:underline"
          href={url(source, member).replace('/browse?', '/classic?')}
        >
          ← Classic
        </a>
        <button
          type="button"
          aria-label="Market source and preview account"
          onClick={() => setShow(true)}
          className={tool}
        >
          <span className="bg-primary-50 text-primary-700 flex items-center rounded-md px-1 py-1 text-xs">
            {source === 'dev' ? 'DEV' : member ? 'Demo' : 'Guest'}
            <ChevronDownIcon className="h-3 w-3" aria-hidden />
          </span>
        </button>
      </div>
      <div className="bg-canvas-0 contents lg:sticky lg:top-0 lg:z-20 lg:flex lg:h-12 lg:items-center lg:gap-3">
        {member && <AccountSummary inline />}
        <form
          role="search"
          className="relative w-full min-w-0 lg:order-1 lg:flex-1"
          onSubmit={(e) => {
            e.preventDefault()
            input.current?.blur()
          }}
        >
          <SearchIcon
            className="text-ink-600 pointer-events-none absolute left-2 top-2 h-5 w-5"
            aria-hidden
          />
          <input
            ref={input}
            value={term}
            maxLength={160}
            autoComplete="off"
            enterKeyHint="search"
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                search('')
                input.current?.blur()
              }
            }}
            placeholder="Search markets, users, topics, posts"
            aria-label="Search markets, users, topics, posts"
            className={clsx(
              'bg-canvas-50 border-ink-200 placeholder:text-ink-600 focus:border-primary-500 h-9 w-full rounded-lg border pl-8 text-base sm:text-sm',
              term ? 'pr-9' : 'pr-2'
            )}
          />
          {term && (
            <button
              type="button"
              aria-label="Clear search"
              className={clsx(
                tool,
                'bg-canvas-50 absolute right-px top-px !h-[34px]'
              )}
              onClick={() => {
                search('')
                input.current?.focus()
              }}
            >
              <XIcon className="h-4 w-4" aria-hidden />
            </button>
          )}
        </form>
      </div>
      {show && (
        <Sheet title="Browse preview" close={() => setShow(false)}>
          <div className="flex flex-col gap-3 text-sm">
            <div className="flex items-center justify-between">
              <strong>{source === 'dev' ? 'DEV' : 'Public'} markets</strong>
              <button
                disabled={busy}
                className={clsx(tool, 'text-primary-700 px-2')}
                onClick={() => {
                  refresh()
                  setShow(false)
                }}
              >
                Refresh prices
              </button>
            </div>
            <p className="text-ink-700">
              Read-only results from Manifold’s{' '}
              {source === 'dev' ? 'DEV' : 'public'} API. Searches go to that API
              without your account. Prices update on refresh.
            </p>
            <a
              className="text-primary-700 font-semibold"
              href={url(other, member)}
            >
              Switch to {other === 'dev' ? 'DEV' : 'public'} markets →
            </a>
            {member && (
              <section className="bg-canvas-50 rounded-xl p-3">
                <h3 className="mb-2 font-bold">
                  Demo account · sample figures
                </h3>
                <dl className="grid grid-cols-[1fr_auto] gap-1 tabular-nums">
                  {demoStats.map(({ label, value }) => (
                    <div key={label} className="contents">
                      <dt>{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}
            <p className="text-ink-700">
              No sign-in, loans or trades. Saves and topic preferences stay in
              this browser.
            </p>
            <a
              className="text-primary-700 font-semibold"
              href={url(source, !member)}
            >
              Preview as {member ? 'guest' : 'member'} →
            </a>
            <Link
              className="text-primary-700 font-semibold"
              href="/lab/preview/compare"
              target="_top"
            >
              Compare with current Browse →
            </Link>
          </div>
        </Sheet>
      )}
    </header>
  )
}

function Chips<T>({
  label,
  options,
  value,
  change,
}: {
  label: string
  options: { key: T; label: string }[]
  value: T
  change: (value: T) => void
}) {
  return (
    <fieldset className="border-0 p-0">
      <legend className="text-ink-800 mb-1.5 text-sm font-semibold">
        {label}
      </legend>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <button
            key={String(o.key)}
            aria-pressed={o.key === value}
            onClick={() => change(o.key)}
            className={clsx(
              'min-h-[36px] rounded-full px-3 text-[13px] font-medium',
              value === o.key
                ? 'bg-primary-700 text-white dark:bg-indigo-600'
                : 'text-ink-800 bg-ink-100 hover:bg-ink-200'
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
    </fieldset>
  )
}
function FilterDialog({
  filters,
  apply,
  close,
}: {
  filters: BrowseFilters
  apply: (f: BrowseFilters) => void
  close: () => void
}) {
  const [draft, set] = useState(filters)
  return (
    <Sheet title="Market filters" close={close}>
      <div className="flex flex-col gap-4">
        <Chips
          label="Status"
          options={STATUSES}
          value={draft.status}
          change={(status) => set({ ...draft, status })}
        />
        <Chips
          label="Minimum liquidity"
          options={LIQUIDITY_TIERS}
          value={draft.liquidity}
          change={(liquidity) => set({ ...draft, liquidity })}
        />
        <Chips
          label="Market type"
          options={CONTRACT_TYPES}
          value={draft.contractType}
          change={(contractType) => set({ ...draft, contractType })}
        />
        <Chips
          label="Perps, sports and race markets"
          options={[
            { key: false, label: 'In their hubs' },
            { key: true, label: 'Show in this list' },
          ]}
          value={!!draft.showHubMarkets}
          change={(showHubMarkets) => set({ ...draft, showHubMarkets })}
        />
        <div className="bg-canvas-0 sticky -bottom-4 flex items-center justify-between py-2">
          <button
            className="text-primary-700 p-2 text-sm font-semibold"
            onClick={() => set(DEFAULT_FILTERS)}
          >
            Reset filters
          </button>
          <button
            className={primary}
            onClick={() => {
              apply(draft)
              close()
            }}
          >
            Apply filters
          </button>
        </div>
      </div>
    </Sheet>
  )
}

export function Preferences({
  favorites,
  change,
  hidden,
  unhide,
}: {
  favorites: string[]
  change: (names: string[]) => void
  hidden: string[]
  unhide: (slug: string) => void
}) {
  return (
    <details className="border-ink-200 mb-2 border-b pb-2">
      <summary className="text-primary-700 cursor-pointer py-2 text-sm font-semibold">
        Your topics · {favorites.length} followed
      </summary>
      <p className="text-ink-700 mb-3 text-sm">
        Choose the topics used in For you on this device.
      </p>
      <div className="flex flex-wrap gap-1">
        {channelNames.map((name) => (
          <button
            key={name}
            aria-pressed={favorites.includes(name)}
            onClick={() =>
              change(
                favorites.includes(name)
                  ? favorites.filter((x) => x !== name)
                  : [...favorites, name]
              )
            }
            className={clsx(
              tool,
              'bg-canvas-50 px-3',
              favorites.includes(name) && active
            )}
          >
            {favorites.includes(name) && (
              <CheckIcon aria-hidden className="mr-1 h-4 w-4" />
            )}
            {name}
          </button>
        ))}
      </div>
      {hidden.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {hidden.map((s) => (
            <button
              key={s}
              className={clsx(tool, 'px-2')}
              onClick={() => unhide(s)}
            >
              Unhide {s}
            </button>
          ))}
        </div>
      )}
    </details>
  )
}

export function SortBar({
  searching,
  member,
  lens,
  setLens,
  filters,
  setFilters,
  cards,
  setCards,
  saved,
  onSaved,
  total,
}: {
  searching: boolean
  member: boolean
  lens: Lens
  setLens: (v: Lens) => void
  filters: BrowseFilters
  setFilters: (v: BrowseFilters) => void
  cards: boolean
  setCards: (v: boolean) => void
  saved: boolean
  onSaved: () => void
  total: number
}) {
  const [dialog, setDialog] = useState<'sort' | 'filters'>()
  const more = MORE_SORTS.find((m) => m.key === lens)
  const count =
    Number(filters.status !== 'open') +
    Number(filters.contractType !== 'ALL') +
    Number(!!filters.showHubMarkets) +
    Number(!!filters.liquidity)
  return (
    <div
      className={clsx(
        'border-ink-200 bg-canvas-0 sticky z-10 flex h-10 min-w-0 items-center gap-0.5 border-b sm:gap-2',
        member ? 'top-12' : 'top-0 lg:top-12'
      )}
    >
      {saved ? (
        <button
          className={clsx(tool, 'text-primary-700 mr-auto px-2')}
          onClick={onSaved}
        >
          ← All markets
        </button>
      ) : (
        <>
          {searching ? (
            <h2 className="text-ink-700 mr-auto text-xs font-semibold">
              Markets
            </h2>
          ) : (
            <div
              role="group"
              aria-label="Sort markets"
              className="scrollbar-hide flex min-w-0 flex-1 items-center overflow-x-auto min-[360px]:gap-0.5"
            >
              {MAIN_LENSES.filter((l) => member || !l.signedInOnly).map((l) => (
                <button
                  key={l.key}
                  aria-pressed={l.key === lens}
                  onClick={() => setLens(l.key)}
                  className={clsx(
                    tool,
                    'whitespace-nowrap px-1 min-[360px]:px-1.5 sm:px-3 sm:text-[13px]',
                    l.key === lens && '!bg-transparent'
                  )}
                >
                  <span
                    className={clsx(
                      'rounded-full py-1.5',
                      l.key === lens &&
                        'bg-ink-900 text-canvas-0 -mx-1 px-1 sm:-mx-3 sm:px-3'
                    )}
                  >
                    {l.label}
                  </span>
                </button>
              ))}
              <button
                aria-label="More sorts"
                aria-pressed={!!more}
                onClick={() => setDialog('sort')}
                className={clsx(
                  tool,
                  'gap-0.5 whitespace-nowrap px-1 sm:px-2',
                  more && active
                )}
              >
                <span className={clsx(more && 'hidden sm:inline')}>
                  {more?.label ?? 'More'}
                </span>
                {more && <span className="sm:hidden">More</span>}
                <ChevronDownIcon
                  aria-hidden
                  className="hidden h-3 w-3 min-[360px]:block"
                />
              </button>
            </div>
          )}
          <button
            aria-label={'Filters' + (count ? ', ' + count + ' applied' : '')}
            className={clsx(tool, 'gap-1 px-1 sm:px-2', count > 0 && active)}
            onClick={() => setDialog('filters')}
          >
            <AdjustmentsIcon aria-hidden className="h-[18px] w-[18px]" />
            <span className="hidden min-[385px]:inline">Filters</span>
            {count > 0 && count}
          </button>
        </>
      )}
      <button
        aria-label="Saved markets"
        title="Saved markets"
        aria-pressed={saved}
        onClick={onSaved}
        className={clsx(tool, 'gap-1 sm:px-2', saved && active)}
      >
        <BookmarkIcon
          className={clsx('h-[18px] w-[18px]', saved && 'fill-current')}
          aria-hidden
        />
        <span className={saved ? '' : 'hidden sm:inline'}>
          Saved{total ? ' ' + total : ''}
        </span>
      </button>
      <div className="border-ink-200 flex shrink-0 items-center sm:border-l sm:pl-2">
        {[false, true].map((grid) => {
          const Icon = grid ? ViewGridIcon : ViewListIcon
          return (
            <button
              key={String(grid)}
              aria-label={grid ? 'Show cards' : 'Show list'}
              title={grid ? 'Show cards' : 'Show list'}
              aria-pressed={grid === cards}
              onClick={() => setCards(grid)}
              className={clsx(
                tool,
                grid === cards && 'hidden sm:flex',
                grid === cards && active
              )}
            >
              <Icon aria-hidden className="h-[18px] w-[18px]" />
            </button>
          )
        })}
      </div>
      {dialog === 'sort' && (
        <Sheet title="More sorts" close={() => setDialog(undefined)}>
          {MORE_SORTS.map((m) => (
            <button
              key={m.key}
              aria-pressed={m.key === lens}
              onClick={() => {
                setLens(m.key)
                setDialog(undefined)
              }}
              className={clsx(
                tool,
                '!h-11 w-full !justify-between px-2 !text-sm',
                m.key === lens && active
              )}
            >
              {m.label}
              {m.key === lens && <CheckIcon className="h-4 w-4" aria-hidden />}
            </button>
          ))}
        </Sheet>
      )}
      {dialog === 'filters' && (
        <FilterDialog
          filters={filters}
          apply={setFilters}
          close={() => setDialog(undefined)}
        />
      )}
    </div>
  )
}
