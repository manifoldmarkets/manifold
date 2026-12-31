import { RefreshIcon } from '@heroicons/react/outline'
import {
  QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
} from '@tanstack/react-query'
import clsx from 'clsx'
import type { Contract } from 'common/contract'
import { uniqBy } from 'lodash'
import { GetServerSideProps } from 'next'
import { useNames } from 'web/components/new-discovery/use-names'
import Head from 'next/head'
import { useRouter } from 'next/router'
import { Home } from 'web/components/new-discovery/home'
import {
  canPreview,
  previewPolicy,
} from 'web/components/new-discovery/preview-access'
import { useEffect, useState } from 'react'
import {
  BrowseFilters,
  CONTRACT_TYPES,
  DEFAULT_FILTERS,
  Lens,
  LIQUIDITY_TIERS,
  MORE_SORTS,
  STATUSES,
} from 'web/components/browse-v2/lens-bar'
import {
  CompactHeader,
  Preferences,
  primary,
  SortBar,
  tool,
} from 'web/components/new-discovery/browse-controls'
import {
  BrowseSearch,
  usePreviewSearch,
} from 'web/components/new-discovery/browse-search'
import { PreviewTickets } from 'web/components/new-discovery/market-actions'
import { CompactMarket } from 'web/components/new-discovery/browse-market'
import {
  BrowseRequest,
  channelNames,
  Cursor,
  marketParams,
  readPage,
  showMarket,
  Source,
  validId,
} from 'web/components/new-discovery/public-feed'
import { TopicBar } from 'web/components/new-discovery/topic-bar'

type Props = { source: Source; member: boolean; startInCards: boolean }
export const getServerSideProps: GetServerSideProps<Props> = async ({
  query,
  res,
}) => {
  if (!canPreview()) return { notFound: true }
  res.setHeader('Content-Security-Policy', previewPolicy())
  return {
    props: {
      auth: null,
      source: query.source === 'dev' ? 'dev' : 'public',
      member:
        query.demo === 'member' ||
        (query.demo !== 'guest' && query.view !== 'home'),
      startInCards: query.layout === 'cards',
    },
  }
}
export default function Preview(props: Props) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
            staleTime: 30000,
            gcTime: 120000,
          },
        },
      })
  )
  return (
    <QueryClientProvider client={client}>
      <PreviewTickets source={props.source}>
        <Browse key={props.source + props.member} {...props} />
      </PreviewTickets>
    </QueryClientProvider>
  )
}

function Browse({ source, member, startInCards }: Props) {
  const router = useRouter()
  const home = router.query.view === 'home'
  function navigate(view: 'home' | 'browse') {
    if (home === (view === 'home')) return
    void router.push(
      {
        pathname: router.pathname,
        query: { ...router.query, view, demo: member ? 'member' : 'guest' },
      },
      undefined,
      { shallow: true, scroll: true }
    )
  }
  const key = 'preview-compact-' + source + (member ? '-member-' : '-guest-')
  const [saved, save, savedTemporary] = useNames(key + 'saved', [], validId)
  const [favorites, follow, favoritesTemporary] = useNames(
    key + 'followed',
    ['AI', 'Science'],
    (name) => channelNames.includes(name)
  )
  const [hidden, hide, hiddenTemporary] = useNames(
    key + 'hidden',
    [],
    (s) => s.length <= 200
  )
  const [input, setInput] = useState('')
  const search = usePreviewSearch(home ? '' : input)
  const { term, pending, searching, showMarkets } = search
  const [topic, setTopic] = useState('')
  const [lens, setLens] = useState<Lens>('best')
  const [filters, setFilters] = useState<BrowseFilters>(DEFAULT_FILTERS)
  const [cards, setCards] = useState(startInCards)
  const [onlySaved, setOnlySaved] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const handle = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(handle)
  }, [])
  const request: BrowseRequest = home
    ? {
        term: '',
        topic: '',
        lens: 'best',
        filters: DEFAULT_FILTERS,
        favorites: [],
      }
    : { term, lens, topic, filters, favorites }
  const params = marketParams(request)
  const noTopics =
    !home && !searching && lens === 'for-you' && !favorites.length
  const ids = !home && onlySaved ? saved : undefined
  const result = useInfiniteQuery({
    queryKey: [
      'browse-preview',
      source,
      ids ? { ids } : noTopics ? 'empty' : params,
    ],
    enabled: showMarkets && !pending && !noTopics,
    initialPageParam: { offset: 0 } as Cursor,
    queryFn: ({ signal, pageParam }) =>
      readPage(source, params, pageParam, signal, ids),
    getNextPageParam: (last, pages, _cursor, cursors) => {
      if (
        !last.next ||
        cursors.some(
          (c) =>
            c.offset === last.next?.offset &&
            c.sportsDiscoveryCursor === last.next.sportsDiscoveryCursor
        )
      )
        return undefined
      if (
        !ids &&
        pages.length > 1 &&
        last.items.length &&
        last.items.every((m) =>
          pages
            .slice(0, -1)
            .some((page) => page.items.some((x) => x.id === m.id))
        )
      )
        return undefined
      return last.next
    },
  })
  const markets = uniqBy(
    result.data?.pages.flatMap((p) => p.items) ?? [],
    'id'
  ).filter(
    (m) =>
      !m.groupSlugs?.some((s) => hidden.includes(s)) &&
      (ids || showMarket(m, request, now))
  )
  const toggleSave = (m: Contract) =>
    saved.includes(m.id)
      ? save(saved.filter((id) => id !== m.id))
      : save([m.id, ...saved])
  const reset = () => {
    setInput('')
    setLens('best')
    setTopic('')
    setFilters(DEFAULT_FILTERS)
    setOnlySaved(false)
  }
  const sort = (next: Lens) => {
    if (next === 'for-you') setTopic('')
    setLens(next)
  }
  const filterSummary = [
    !searching &&
      (lens === 'for-you'
        ? 'Following ' + (favorites.join(', ') || 'no topics')
        : MORE_SORTS.find((s) => s.key === lens)?.label),
    filters.status !== 'open' &&
      STATUSES.find((s) => s.key === filters.status)?.label,
    filters.liquidity &&
      LIQUIDITY_TIERS.find((t) => t.key === filters.liquidity)?.label,
    filters.contractType !== 'ALL' &&
      CONTRACT_TYPES.find((t) => t.key === filters.contractType)?.label,
    filters.showHubMarkets && 'Include hubs',
  ]
    .filter(Boolean)
    .join(' · ')
  const loading = !noTopics && result.isPending
  return (
    <div className="bg-canvas-0 text-ink-900 min-h-screen">
      <Head>
        <title>
          {(home ? 'Home' : 'Browse') +
            ' · Manifold ' +
            (source === 'dev' ? 'DEV' : 'preview')}
        </title>
        <meta name="robots" content="noindex,nofollow" />
      </Head>
      <div className="mx-auto max-w-6xl px-2 sm:px-4 lg:px-6">
        <CompactHeader
          source={source}
          member={member}
          home={home}
          navigate={navigate}
          term={home ? '' : input}
          search={(q) => {
            if (home) {
              reset()
              navigate('browse')
            }
            if (onlySaved) setOnlySaved(false)
            setInput(q)
          }}
          refresh={() => {
            void result.refetch()
          }}
          busy={result.isFetching || noTopics || pending || !showMarkets}
        />
        <main id="main-content">
          <h1 className="sr-only">
            {home ? 'Manifold home' : 'Browse markets'}
          </h1>
          <TopicBar
            names={channelNames}
            source={source}
            topic={home ? '' : topic}
            home={home}
            choose={(name) => {
              if (home) {
                reset()
                navigate('browse')
              }
              setTopic(name)
              setOnlySaved(false)
              if (lens === 'for-you') setLens('best')
            }}
            manage={
              <Preferences
                favorites={favorites}
                change={follow}
                hidden={hidden}
                unhide={(slug) => hide(hidden.filter((s) => s !== slug))}
              />
            }
          />
          {searching && (
            <BrowseSearch search={search} source={source} hidden={hidden} />
          )}
          {!home && showMarkets && (
            <>
              <SortBar
                searching={searching}
                member={member}
                lens={lens}
                setLens={sort}
                filters={filters}
                setFilters={setFilters}
                cards={cards}
                setCards={setCards}
                saved={onlySaved}
                total={saved.length}
                onSaved={() => {
                  reset()
                  setOnlySaved(!onlySaved)
                }}
              />
              {filterSummary && (
                <div className="text-ink-700 flex items-center justify-between gap-2 text-xs">
                  <span className="truncate">{filterSummary}</span>
                  <button
                    className={clsx(tool, 'text-primary-700 px-2')}
                    onClick={reset}
                  >
                    Reset
                  </button>
                </div>
              )}
            </>
          )}
          {!showMarkets || pending ? null : loading ? (
            <div role="status" className="py-6 text-center text-sm">
              Loading markets…
            </div>
          ) : (
            <>
              {markets.length > 0 ? (
                home ? (
                  <Home
                    markets={markets}
                    source={source}
                    now={now}
                    saved={saved}
                    hidden={hidden}
                    save={toggleSave}
                    hide={(slug) => hide([...hidden, slug])}
                    browse={(target) => {
                      reset()
                      if (target === 'saved') setOnlySaved(true)
                      else setLens(target)
                      navigate('browse')
                    }}
                  />
                ) : (
                  <section aria-label="Market results">
                    <span role="status" className="sr-only">
                      {markets.length} markets shown
                    </span>
                    <ul
                      className={
                        cards
                          ? 'mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3'
                          : 'divide-ink-200 divide-y'
                      }
                    >
                      {markets.map((m) => (
                        <CompactMarket
                          key={m.id}
                          m={m}
                          now={now}
                          source={source}
                          cards={cards}
                          saved={saved.includes(m.id)}
                          save={() => toggleSave(m)}
                          hide={(slug) => hide([...hidden, slug])}
                        />
                      ))}
                    </ul>
                  </section>
                )
              ) : (
                !result.isError && (
                  <div className="py-8 text-center text-sm" role="status">
                    <p className="mb-3">
                      {noTopics
                        ? 'Choose topics under Topics → Your topics to use For you.'
                        : onlySaved
                        ? 'No visible saved markets. Save a market from its ••• menu.'
                        : result.hasNextPage
                        ? 'No visible markets on this page.'
                        : 'No markets match these filters.'}
                    </p>
                    <button
                      className={primary}
                      onClick={() => {
                        reset()
                        navigate('browse')
                      }}
                    >
                      Show all markets
                    </button>
                  </div>
                )
              )}
              {result.isError ? (
                <div role="alert" className="py-6 text-center text-sm">
                  Couldn’t load {source === 'dev' ? 'DEV' : 'public'} markets.
                  <button
                    className="text-primary-700 p-2 font-semibold"
                    onClick={() =>
                      result.isFetchNextPageError
                        ? result.fetchNextPage()
                        : result.refetch()
                    }
                  >
                    Try again
                  </button>
                </div>
              ) : (
                !home &&
                result.hasNextPage && (
                  <button
                    className={clsx(primary, 'mx-auto my-4 block')}
                    onClick={() => result.fetchNextPage()}
                    disabled={result.isFetching}
                  >
                    {result.isFetchingNextPage
                      ? 'Loading more…'
                      : 'Load more markets'}
                  </button>
                )
              )}
            </>
          )}
          <div className="text-ink-600 flex flex-wrap items-center justify-center gap-2 pb-8 pt-4 text-xs">
            {source === 'dev' ? 'DEV' : 'Public'} prices ·{' '}
            {member ? 'Demo account' : 'Guest'} · Read only
            <button
              aria-label="Refresh markets"
              className={tool}
              disabled={
                result.isFetching || noTopics || pending || !showMarkets
              }
              onClick={() => result.refetch()}
            >
              <RefreshIcon className="h-4 w-4" aria-hidden />
            </button>
            {(savedTemporary || hiddenTemporary || favoritesTemporary) && (
              <span>Storage unavailable. Changes last until reload.</span>
            )}
          </div>
        </main>
      </div>
    </div>
  )
}
