import {
  SearchIcon,
  ViewGridIcon,
  ViewListIcon,
  XIcon,
} from '@heroicons/react/outline'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import clsx from 'clsx'
import { Contract } from 'common/contract'
import { useRouter } from 'next/router'
import { useEffect, useRef, useState } from 'react'

import { LoadMoreUntilNotVisible } from 'web/components/widgets/visibility-observer'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'
import { useIsMobile } from 'web/hooks/use-is-mobile'
import { useUser } from 'web/hooks/use-user'
import { firebaseLogin } from 'web/lib/firebase/users'
import { track } from 'web/lib/service/analytics'
import { listGroupsBySlug } from 'web/lib/supabase/groups'
import { safeLocalStorage } from 'web/lib/util/local'
import { BrowseTopicsProvider, useBrowseTopics } from './browse-topics'
import { capSportsMarkets, filterHouseMarkets } from './house-markets'
import {
  ALL_TOPICS,
  BrowseFilters,
  BrowseLayout,
  CONTRACT_TYPES,
  DEFAULT_FILTERS,
  FilterChoice,
  LIQUIDITY_TIERS,
  Lens,
  LensBar,
  MAIN_LENSES,
  MORE_SORTS,
  sortForLens,
  STATUSES,
  TopicChoice,
  TopicPills,
} from './lens-bar'
import {
  MarketCard,
  MarketCardSkeleton,
  MarketListRow,
  MarketRowSkeleton,
} from './market-card'
import { BrowseMarketsQuery, useBrowseMarkets } from './use-browse-markets'
import { YourTopicsModal } from './your-topics-modal'
import { useScrollReveal } from './use-scroll-reveal'
import { SearchCategory, SearchResults, SearchTabs } from './search-results'

// Same page size as the classic page; most browse lists never load a
// second page.
const PAGE_SIZE = 40

export function BrowseV2() {
  const user = useUser()
  // Remount when the account changes (sign in, out, or switch) so no
  // optimistic topic state or cached results carry over. The first resolved
  // account keeps the initial mount, so a normal page load mounts once.
  const firstAccount = useRef<string>()
  const account = user === undefined ? undefined : user?.id ?? 'anon'
  if (account !== undefined && firstAccount.current === undefined)
    firstAccount.current = account
  const mountKey =
    account === undefined || account === firstAccount.current
      ? 'initial'
      : account
  return (
    <BrowseTopicsProvider key={mountKey}>
      <BrowseV2Inner />
    </BrowseTopicsProvider>
  )
}

function BrowseV2Inner() {
  const user = useUser()
  const signedIn = !!user
  const topics = useBrowseTopics()

  // Sort and layout are habits, so both are remembered on this device.
  const [savedLens, setSavedLens, lensReady] = usePersistentLocalState<Lens>(
    'best',
    'browse-v2-lens'
  )
  const isMobile = useIsMobile()
  const searchRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const filtersRef = useRef<HTMLDivElement>(null)
  useScrollReveal(searchRef, filtersRef, isMobile)
  const [layout, setLayout] = usePersistentLocalState<BrowseLayout>(
    'list',
    'browse-v2-layout-v3'
  )
  const [topicChoice, setTopicChoice] = usePersistentInMemoryState<TopicChoice>(
    ALL_TOPICS,
    'browse-v2-topic'
  )
  const [sessionFilters, setSessionFilters] =
    usePersistentInMemoryState<BrowseFilters>(
      DEFAULT_FILTERS,
      'browse-v2-filters'
    )
  const [hideManifoldSports, setHideManifoldSports] = usePersistentLocalState(
    false,
    'browse-v2-hide-manifold-sports'
  )
  const [hideManifoldPolitics, setHideManifoldPolitics] =
    usePersistentLocalState(false, 'browse-v2-hide-manifold-politics')
  const filters: BrowseFilters = {
    ...sessionFilters,
    hideManifoldSports: safeLocalStorage
      ? hideManifoldSports
      : !!sessionFilters.hideManifoldSports,
    hideManifoldPolitics: safeLocalStorage
      ? hideManifoldPolitics
      : !!sessionFilters.hideManifoldPolitics,
  }
  const setFilters = (next: BrowseFilters, choice?: FilterChoice) => {
    // Write each explicit choice even if another tab has since changed it.
    if (choice === 'hideManifoldSports' || choice === 'reset')
      setHideManifoldSports(next.hideManifoldSports)
    if (choice === 'hideManifoldPolitics' || choice === 'reset')
      setHideManifoldPolitics(next.hideManifoldPolitics)
    setSessionFilters(next)
  }
  const [input, setInput] = usePersistentInMemoryState('', 'browse-v2-term')
  // Whether the person has typed since the box last sent its search event.
  // The query is kept for the visit and the box is focused on arrival, so
  // without this a restored or linked query would be sent again on the next
  // tap, once for every market opened from the results.
  const typedSinceSearchEvent = useRef(false)
  const [term, setTerm] = useState(input.trim())
  const [searchCategory, setSearchCategory] = useState<SearchCategory>('all')
  useEffect(() => {
    if (!term) setSearchCategory('all')
  }, [term])
  useEffect(() => {
    const t = setTimeout(() => setTerm(input.trim()), 300)
    return () => clearTimeout(t)
  }, [input])
  const [yourTopicsOpen, setYourTopicsOpen] = useState(false)

  // Links into browse (/browse?q=..., ?tf=<topic>, ?s=, ?f=, ?fy=1, ?ct=,
  // ?li=) keep working: apply them once before the first fetch.
  const router = useRouter()
  const urlApplied = useRef(false)
  const [urlReady, setUrlReady] = useState(false)
  useEffect(() => {
    if (!router.isReady || urlApplied.current) return
    urlApplied.current = true
    const param = (k: string) => {
      const v = router.query[k]
      return typeof v === 'string' ? v : undefined
    }
    const q = param('q')
    if (q !== undefined) {
      setInput(q)
      setTerm(q.trim())
    }
    const tf = param('tf')
    if (tf && /^[a-zA-Z0-9_-]+$/.test(tf)) {
      setTopicChoice({
        key: `url:${tf}`,
        label: tf.replace(/-/g, ' '),
        topicSlug: tf,
      })
      listGroupsBySlug([tf]).then(([g]) => {
        if (g)
          setTopicChoice({ key: `url:${tf}`, label: g.name, topicSlug: tf })
      })
    }
    const sort = param('s')
    const linkedLens =
      MAIN_LENSES.find((l) => !l.signedInOnly && l.sort === sort) ??
      MORE_SORTS.find((s) => s.key === sort)
    if (param('fy') === '1') setSavedLens('for-you')
    else if (linkedLens) setSavedLens(linkedLens.key)
    const status = STATUSES.find((x) => x.key === param('f'))?.key
    const type = CONTRACT_TYPES.find((x) => x.key === param('ct'))?.key
    const li = param('li')
    const liquidity = LIQUIDITY_TIERS.find(
      (x) => li && x.key === Number(li)
    )?.key
    if (status || type || liquidity)
      setSessionFilters((current) => ({
        ...current,
        status: status ?? DEFAULT_FILTERS.status,
        contractType: type ?? DEFAULT_FILTERS.contractType,
        liquidity,
      }))
    setUrlReady(true)
  }, [router.isReady])

  useEffect(() => {
    if (!urlReady) return
    // Select the restored query once on arrival, so typing replaces it.
    searchInputRef.current?.focus({ preventScroll: true })
    searchInputRef.current?.select()
  }, [urlReady])

  const followedChoices: TopicChoice[] = (topics.followed ?? []).map((g) => ({
    key: `topic:${g.slug}`,
    label: g.name,
    topicSlug: g.slug,
  }))
  const knownLens =
    MAIN_LENSES.some((l) => l.key === savedLens) ||
    MORE_SORTS.some((s) => s.key === savedLens)
  // A topic the user no longer follows, or a signed-out visitor's followed
  // filter, falls back to All.
  const topic =
    topicChoice.key.startsWith('topic:') &&
    topics.followed &&
    !followedChoices.some((t) => t.key === topicChoice.key)
      ? ALL_TOPICS
      : !signedIn &&
        (topicChoice.key === 'followed' || topicChoice.key.startsWith('topic:'))
      ? ALL_TOPICS
      : topicChoice
  const lens: Lens = !knownLens
    ? 'best'
    : savedLens === 'for-you' && (!signedIn || topic.key !== 'all')
    ? 'best'
    : savedLens
  const searching = term.length > 0
  const showMarkets =
    !searching || searchCategory === 'all' || searchCategory === 'markets'

  const query: BrowseMarketsQuery | undefined =
    showMarkets && lensReady && urlReady
      ? {
          term: searching ? term : undefined,
          enableSemanticSearch: term.trim() ? true : undefined,
          sort: searching ? 'score' : sortForLens(lens),
          filter:
            lens === 'close-date' && !searching && filters.status === 'all'
              ? 'open'
              : filters.status,
          contractType: filters.contractType,
          liquidity: filters.liquidity,
          forYou: lens === 'for-you' && !searching ? '1' : '0',
          token: 'MANA',
          gids: topic.gids,
          topicSlug: topic.topicSlug,
        }
      : undefined
  const {
    contracts,
    hasMore,
    loadMore,
    loading,
    error,
    retry: retryMarkets,
  } = useBrowseMarkets(query, PAGE_SIZE, topics.version)
  const generalList =
    !searching && topic.key === 'all' && filters.contractType === 'ALL'
  const allowed = contracts?.filter((c) => !topics.isExcluded(c))
  const filtered =
    generalList && allowed ? filterHouseMarkets(allowed, filters) : allowed
  const capSports =
    generalList &&
    !filters.hideManifoldSports &&
    (lens === 'for-you' || lens === 'best' || lens === 'hot')
  // A retry clears the error while the next page is still in flight.
  const exhausted = !loading && !hasMore && error === undefined
  const visible =
    capSports && filtered ? capSportsMarkets(filtered, exhausted) : filtered
  // Say nothing matches only once the feed has ended or failed: with Hide on,
  // a first page can hold only hidden markets while more are still coming,
  // and a retry is still loading.
  const noneShown =
    !!visible && visible.length === 0 && (exhausted || error !== undefined)

  const lensLabel =
    MAIN_LENSES.find((l) => l.key === lens)?.label ??
    MORE_SORTS.find((s) => s.key === lens)?.label ??
    ''
  const heading = searching
    ? `Results for “${term}”`
    : `${lensLabel}${topic.key === 'all' ? '' : ` · ${topic.label}`}`
  const noFollows = topic.key === 'followed' && topics.followed?.length === 0

  const onLens = (next: Lens) => {
    track('browse v2 lens', { lens: next })
    if (next === 'for-you') setTopicChoice(ALL_TOPICS)
    setSavedLens(next)
    setInput('')
  }
  const onTopic = (next: TopicChoice) => {
    track('browse v2 topic', { topic: next.key })
    setTopicChoice(next)
  }
  const onFilters = (next: BrowseFilters, choice?: FilterChoice) => {
    track('browse v2 filters', { ...next })
    setFilters(next, choice)
  }
  const onLayout = (next: BrowseLayout) => {
    track('browse v2 layout', { layout: next })
    setLayout(next)
  }
  const openYourTopics = () => {
    if (!signedIn) {
      firebaseLogin()
      return
    }
    track('browse v2 your topics open')
    setYourTopicsOpen(true)
  }
  const resetFilters = () => {
    setTopicChoice(ALL_TOPICS)
    setFilters(DEFAULT_FILTERS, 'reset')
    setInput('')
  }
  const section = `browse-v2 ${searching ? 'search' : lens} ${layout}`

  return (
    <div className="flex w-full min-w-0 flex-col gap-2 pb-10">
      <div
        ref={searchRef}
        className="bg-canvas-0 sticky top-0 z-30 flex h-[44px] shrink-0 items-center gap-2 px-2 py-0.5 will-change-transform sm:h-9 sm:py-0 sm:will-change-auto lg:px-0"
      >
        <h1 className="sr-only">Browse</h1>
        <label className="border-ink-300 focus-within:border-primary-500 bg-canvas-0 flex min-w-0 flex-1 items-center gap-2 rounded-md border px-3 py-1.5 transition-colors">
          <SearchIcon className="text-ink-400 h-5 w-5 shrink-0" />
          <span className="sr-only">
            Search markets, users, topics, and posts
          </span>
          <input
            ref={searchInputRef}
            type="search"
            value={input}
            onChange={(e) => {
              typedSinceSearchEvent.current = true
              setInput(e.target.value)
            }}
            // The event Classic's search box sends, once for each query
            // the person types (see BROWSE_ROLLOUT.md on comparing them).
            onBlur={() => {
              if (!typedSinceSearchEvent.current || !input.trim()) return
              typedSinceSearchEvent.current = false
              track('search', { query: input, location: 'browse-v2' })
            }}
            placeholder="Search markets, users, topics, and posts"
            className="text-ink-1000 placeholder:text-ink-400 min-w-0 flex-1 text-ellipsis border-0 bg-transparent p-0 text-base focus:outline-none focus:ring-0 sm:text-sm [&::-webkit-search-cancel-button]:hidden"
          />
          {input && (
            <button
              type="button"
              onClick={() => setInput('')}
              aria-label="Clear search"
              className="text-ink-400 hover:text-ink-700"
            >
              <XIcon className="h-4 w-4" />
            </button>
          )}
        </label>
        {/* Phones: one button that flips between cards and list, so the
              layout switch isn't hidden at the end of the scrolling row. */}
        {showMarkets && (
          <button
            type="button"
            onClick={() => onLayout(layout === 'list' ? 'cards' : 'list')}
            aria-label={layout === 'list' ? 'Show cards' : 'Show list'}
            title={layout === 'list' ? 'Show cards' : 'Show list'}
            className="border-ink-300 text-ink-600 hover:text-ink-900 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border sm:hidden"
          >
            {layout === 'list' ? (
              <ViewGridIcon className="h-4 w-4" />
            ) : (
              <ViewListIcon className="h-4 w-4" />
            )}
          </button>
        )}
      </div>

      <div
        ref={filtersRef}
        className="bg-canvas-0 before:bg-canvas-0 sticky top-[44px] z-20 px-2 py-0.5 will-change-transform before:pointer-events-none before:absolute before:inset-x-0 before:-top-1 before:h-1 sm:top-9 sm:will-change-auto lg:px-0"
      >
        <LensBar
          lens={lens}
          onLens={onLens}
          signedIn={signedIn}
          topic={topic}
          followedTopics={followedChoices}
          onTopic={onTopic}
          filters={filters}
          onFilters={onFilters}
          layout={layout}
          onLayout={onLayout}
          onYourTopics={openYourTopics}
          searching={searching}
          searchTabs={
            searching ? (
              <SearchTabs
                category={searchCategory}
                onCategory={setSearchCategory}
              />
            ) : undefined
          }
          showMarketFilters={showMarkets}
        />
      </div>

      {!searching && !input.trim() && (
        <TopicPills topic={topic} onTopic={onTopic} />
      )}

      <section
        aria-labelledby="browse-results"
        className="flex flex-col gap-2 px-2 lg:px-0"
      >
        <h2
          id="browse-results"
          className={clsx(
            'text-ink-900 text-xs font-semibold',
            !searching && topic.key === 'all' && 'sr-only'
          )}
        >
          {heading}
        </h2>
        {searching && (
          <SearchResults
            key={term}
            term={term}
            category={searchCategory}
            onCategory={setSearchCategory}
          />
        )}
        {showMarkets && (
          <>
            {searching && (
              <h3 className="text-ink-700 text-xs font-semibold">
                Markets ·{' '}
                {STATUSES.find((s) => s.key === filters.status)?.label}
                {topic.key !== 'all' ? ` · ${topic.label}` : ''}
              </h3>
            )}
            <Results
              layout={layout}
              contracts={visible}
              section={section}
              hasMore={hasMore}
              loadMore={loadMore}
            />
            {error && !!visible?.length && (
              <p role="alert" className="text-ink-600 py-2 text-sm">
                More markets failed to load.{' '}
                <button
                  type="button"
                  className="text-primary-700"
                  onClick={() => retryMarkets()}
                >
                  Try again
                </button>
              </p>
            )}
            {searching && noneShown ? (
              <p className="text-ink-500 py-2 text-sm">
                {error
                  ? 'Markets failed to load.'
                  : 'No markets match this search and its filters.'}{' '}
                <button
                  type="button"
                  className="text-primary-700"
                  onClick={
                    error
                      ? () => retryMarkets()
                      : () => {
                          setTopicChoice(ALL_TOPICS)
                          setSessionFilters((current) => ({
                            ...current,
                            status: 'all',
                            liquidity: DEFAULT_FILTERS.liquidity,
                            contractType: DEFAULT_FILTERS.contractType,
                          }))
                        }
                  }
                >
                  {error ? 'Try again' : 'Search all markets'}
                </button>
              </p>
            ) : (
              noneShown && (
                <EmptyState
                  message={
                    error
                      ? 'Markets failed to load. Try again in a moment.'
                      : noFollows
                      ? "You don't follow any topics yet."
                      : 'No markets match these filters.'
                  }
                  action={
                    error
                      ? {
                          label: 'Try again',
                          onClick: () => retryMarkets(),
                        }
                      : noFollows
                      ? {
                          label: 'Pick topics to follow',
                          onClick: openYourTopics,
                        }
                      : {
                          label: 'Clear search and filters',
                          onClick: resetFilters,
                        }
                  }
                />
              )
            )}
          </>
        )}
      </section>

      {yourTopicsOpen && (
        <YourTopicsModal open={yourTopicsOpen} setOpen={setYourTopicsOpen} />
      )}
    </div>
  )
}

function Results(props: {
  layout: BrowseLayout
  contracts: Contract[] | undefined
  section: string
  hasMore: boolean
  loadMore: () => Promise<boolean>
}) {
  const { layout, contracts, section, hasMore, loadMore } = props
  const list = layout === 'list'
  const Market = list ? MarketListRow : MarketCard
  const Skeleton = list ? MarketRowSkeleton : MarketCardSkeleton
  return (
    <div
      className={
        list
          ? 'bg-canvas-0 -mx-2 flex flex-col lg:mx-0'
          : 'grid grid-cols-1 gap-3 sm:grid-cols-2'
      }
    >
      {contracts
        ? contracts.map((c) => (
            <Market key={c.id} contract={c} section={section} />
          ))
        : Array.from({ length: list ? 8 : 6 }, (_, i) => <Skeleton key={i} />)}
      {contracts && hasMore && (
        <>
          <div className="col-span-full">
            <LoadMoreUntilNotVisible loadMore={loadMore} />
          </div>
          <Skeleton />
          {!list && <Skeleton />}
        </>
      )}
    </div>
  )
}

function EmptyState(props: {
  message: string
  action: { label: string; onClick: () => void }
}) {
  const { message, action } = props
  return (
    <div
      className={clsx(
        'border-ink-200 dark:border-ink-300 flex flex-col items-center gap-3 rounded-xl border border-dashed px-4 py-10 text-center'
      )}
    >
      <p className="text-ink-600 m-0">{message}</p>
      <button
        type="button"
        onClick={action.onClick}
        className="text-primary-700 hover:text-primary-800 text-sm font-medium"
      >
        {action.label}
      </button>
    </div>
  )
}
