import {
  QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
} from '@tanstack/react-query'
import { uniqBy } from 'lodash'
import type { GetServerSideProps } from 'next'
import Head from 'next/head'
import { useState, useEffect } from 'react'
import { AuthContext } from 'web/components/auth-context'
import {
  traderColumn,
  probColumn,
  liquidityColumn,
} from 'web/components/contract/contract-table-col-formats'
import {
  DEFAULT_FILTERS,
  Lens,
  MAIN_LENSES,
  MORE_SORTS,
  STATUSES,
} from 'web/components/browse-v2/lens-bar'
import { FilterPill } from 'web/components/search/filter-pills'
import { Creator } from 'web/components/new-discovery/browse-market'
import {
  BetControl,
  MarketMenu,
  PreviewTickets,
  marketUrl,
} from 'web/components/new-discovery/market-actions'
import {
  BrowseSearch,
  usePreviewSearch,
} from 'web/components/new-discovery/browse-search'
import {
  AccountSummary,
  primary,
  tool,
} from 'web/components/new-discovery/browse-controls'
import {
  canPreview,
  previewPolicy,
} from 'web/components/new-discovery/preview-access'
import {
  channelNames,
  Cursor,
  marketParams,
  readPage,
  Source,
} from 'web/components/new-discovery/public-feed'
import { useNames } from 'web/components/new-discovery/use-names'
import { validId } from 'web/components/new-discovery/public-feed'

const Traders = traderColumn.content
const Probability = probColumn.content
const Liquidity = liquidityColumn.content
type Props = { source: Source; member: boolean }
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
      member: query.demo === 'member',
    },
  }
}
export default function Classic(props: Props) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: false },
        },
      })
  )
  return (
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={null}>
        <PreviewTickets source={props.source}>
          <ClassicFeed {...props} />
        </PreviewTickets>
      </AuthContext.Provider>
    </QueryClientProvider>
  )
}
// Use the existing table and filter pills with the preview's anonymous
// reader. Mounting Search would also mount assignment and event hooks.
function ClassicFeed({ source, member }: Props) {
  const base =
    '/lab/preview/browse?source=' +
    source +
    '&demo=' +
    (member ? 'member' : 'guest')
  const key = 'preview-compact-' + source + (member ? '-member-' : '-guest-')
  const [saved, save] = useNames(key + 'saved', [], validId)
  const [hidden, hide] = useNames(key + 'hidden', [], (s) => s.length <= 200)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(t)
  }, [])
  const [input, setInput] = useState('')
  const search = usePreviewSearch(input)
  const { searching, term, showMarkets, pending } = search
  const [lens, setLens] = useState<Lens>('best')
  const [status, setStatus] = useState<typeof DEFAULT_FILTERS.status>('all')
  const [topic, setTopic] = useState('')
  const params = marketParams({
    term,
    topic,
    lens,
    filters: { ...DEFAULT_FILTERS, status },
    favorites: [],
  })
  const results = useInfiniteQuery({
    queryKey: ['classic', source, params],
    enabled: !pending && showMarkets,
    initialPageParam: { offset: 0 } as Cursor,
    queryFn: ({ signal, pageParam }) =>
      readPage(source, params, pageParam, signal),
    getNextPageParam: (page, _pages, _last, cursors) =>
      cursors.some(
        (c) =>
          c.offset === page.next?.offset &&
          c.sportsDiscoveryCursor === page.next?.sportsDiscoveryCursor
      )
        ? undefined
        : page.next,
  })
  const markets = uniqBy(
    results.data?.pages.flatMap((p) => p.items) ?? [],
    'id'
  ).filter((m) => !m.groupSlugs?.some((s) => hidden.includes(s)))
  return (
    <main
      id="main-content"
      className="text-ink-900 mx-auto max-w-3xl px-2 py-3"
    >
      <Head>
        <title>Classic Browse · Preview</title>
        <meta name="robots" content="noindex,nofollow" />
      </Head>
      <nav className="text-primary-700 flex items-center justify-between gap-3 pb-2 text-xs font-semibold">
        <a href={base + '&view=home'}>Home</a>
        <h1 className="text-ink-1000 text-sm font-bold">
          Classic Browse
          {member && (
            <span className="text-ink-600 ml-1 text-[11px] font-medium">
              Demo
            </span>
          )}
        </h1>
        <a href={base}>New Browse →</a>
      </nav>
      {member && <AccountSummary />}
      <input
        className="border-ink-300 bg-canvas-0 h-10 w-full rounded-lg border px-3"
        value={input}
        placeholder="Search markets, users, topics, posts"
        aria-label="Search markets, users, topics, posts"
        autoComplete="off"
        maxLength={160}
        type="search"
        onChange={(e) => setInput(e.target.value)}
      />
      <div className="my-2 flex gap-1 overflow-auto">
        <FilterPill selected={!topic} onSelect={() => setTopic('')}>
          All
        </FilterPill>
        <div className="scrollbar-hide flex gap-1 overflow-auto">
          {channelNames.map((n) => (
            <FilterPill
              key={n}
              selected={topic === n}
              onSelect={() => setTopic(n)}
            >
              {n}
            </FilterPill>
          ))}
        </div>
      </div>
      {searching && (
        <BrowseSearch search={search} source={source} hidden={hidden} />
      )}
      {showMarkets && (
        <div className="mb-2 flex items-center gap-2 text-sm">
          {searching ? (
            <h2 className="font-semibold">Markets</h2>
          ) : (
            <select
              className="bg-canvas-50 h-9 min-w-0 rounded-full px-2"
              aria-label="Sort"
              value={lens}
              onChange={(e) => setLens(e.target.value as Lens)}
            >
              {[
                ...MAIN_LENSES.filter((l) => !l.signedInOnly),
                ...MORE_SORTS,
              ].map((l) => (
                <option key={l.key} value={l.key}>
                  {l.label}
                </option>
              ))}
            </select>
          )}
          <select
            className="bg-canvas-50 h-9 rounded-full px-2"
            aria-label="Status"
            value={status}
            onChange={(e) => setStatus(e.target.value as typeof status)}
          >
            {STATUSES.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </select>
          <span className="text-ink-600 ml-auto hidden text-xs sm:inline">
            Read-only preview
          </span>
        </div>
      )}
      {!showMarkets || pending ? null : results.isPending ? (
        <p role="status">Loading markets…</p>
      ) : (
        <>
          {markets.map((m) => {
            const controls = {
              m,
              source,
              now,
              saved: saved.includes(m.id),
              save: () =>
                save(
                  saved.includes(m.id)
                    ? saved.filter((id) => id !== m.id)
                    : [m.id, ...saved]
                ),
            }
            return (
              <div key={m.id} className="flex min-w-0 items-start gap-1">
                <a
                  href={marketUrl(m, source)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:bg-primary-100 focus-visible:bg-primary-100 flex min-w-0 flex-1 flex-col gap-1 rounded-md px-1 py-2 sm:flex-row sm:items-start sm:gap-3"
                >
                  <span className="flex min-w-0 flex-1 items-start gap-2 sm:gap-4">
                    <Creator m={m} />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {m.question}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center justify-end">
                    <span className="flex w-[55px]">
                      {/* Bounties use a signed app comment lookup instead of a trader count. */}
                      {m.outcomeType !== 'BOUNTIED_QUESTION' && (
                        <Traders contract={m} />
                      )}
                    </span>
                    <span className="flex w-[72px]">
                      <Probability contract={m} />
                    </span>
                    {m.outcomeType !== 'POLL' && (
                      <span className="hidden sm:flex sm:w-8">
                        <Liquidity contract={m} />
                      </span>
                    )}
                  </span>
                </a>
                <div className="flex shrink-0 flex-col items-end pt-1 sm:flex-row sm:items-center">
                  <MarketMenu
                    {...controls}
                    hide={(slug) => hide([...hidden, slug])}
                  />
                  <BetControl {...controls} />
                </div>
              </div>
            )
          })}
          {!markets.length && !results.isError && (
            <p role="status">No markets found.</p>
          )}
          {results.hasNextPage && !results.isError && (
            <button
              className={primary}
              disabled={results.isFetching}
              onClick={() => results.fetchNextPage()}
            >
              Load more markets
            </button>
          )}
          {results.isError && (
            <button
              className={tool}
              onClick={() =>
                results.isFetchNextPageError
                  ? results.fetchNextPage()
                  : results.refetch()
              }
            >
              Try again
            </button>
          )}
        </>
      )}
    </main>
  )
}
