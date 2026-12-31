import { SearchIcon } from '@heroicons/react/outline'
import type { GetServerSideProps } from 'next'
import Head from 'next/head'
import { useEffect, useState } from 'react'
import type { Contract } from 'common/contract'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { PreviewPage } from 'web/components/new-discovery/preview-page'
import { BrowseRail } from 'web/components/new-discovery/browse-rail'
import { BrowseTopicsProvider } from 'web/components/browse-v2/browse-topics'
import { HubCards } from 'web/components/browse-v2/hub-cards'
import {
  ALL_TOPICS,
  DEFAULT_FILTERS,
  LensBar,
} from 'web/components/browse-v2/lens-bar'
import { MarketCard, MarketListRow } from 'web/components/browse-v2/market-card'
import { ManifoldLogo } from 'web/components/nav/manifold-logo'
import {
  canPreview,
  previewPolicy,
} from 'web/components/new-discovery/preview-access'
import {
  BrowseRequest,
  marketParams,
  readPage,
  showMarket,
} from 'web/components/new-discovery/public-feed'

// Compare the existing visual components against the same public feed.
// Avoid Page (pending bets), BrowseV2 (URL search) and rollout hooks.
export const getServerSideProps: GetServerSideProps = async ({
  query,
  res,
}) => {
  if (!canPreview() || Object.keys(query).length) return { notFound: true }
  res.setHeader('Content-Security-Policy', previewPolicy())
  return { props: { auth: null } }
}
const noop = () => {}
// React 19 renders inert on the server. Our React 18 types omit the attribute.
const readOnly = { inert: true }
const request: BrowseRequest = {
  term: '',
  lens: 'best',
  topic: '',
  favorites: [],
  filters: DEFAULT_FILTERS,
}
export default function Reference() {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: false },
        },
      })
  )
  const [mobile, setMobile] = useState<boolean>()
  const [rows, setRows] = useState<Contract[] | null>()
  useEffect(() => {
    const controller = new AbortController()
    const media = window.matchMedia('(max-width:639px)')
    const resize = () => setMobile(media.matches)
    resize()
    media.addEventListener('change', resize)
    readPage('public', marketParams(request), { offset: 0 }, controller.signal)
      .then((page) =>
        setRows(
          page.items
            .filter((m) => showMarket(m, request, Date.now()))
            .slice(0, 16)
        )
      )
      .catch(() => {
        if (!controller.signal.aborted) setRows(null)
      })
    return () => {
      media.removeEventListener('change', resize)
      controller.abort()
    }
  }, [])
  const Row = mobile ? MarketListRow : MarketCard
  return (
    <QueryClientProvider client={client}>
      <Head>
        <title>Current signed-out Browse layout · Manifold</title>
        <meta name="robots" content="noindex,nofollow" />
      </Head>
      <p className="sr-only">
        Read-only layout reference for the current signed-out Browse.
      </p>
      <div {...readOnly} className="pointer-events-none">
        <PreviewPage
          source="public"
          member={false}
          rail={
            <BrowseRail source="public" topic="" hidden={[]} now={Date.now()} />
          }
        >
          <div className="flex flex-col gap-2 py-1">
            <div className="text-primary-700 flex items-center justify-between text-lg">
              <span className="lg:hidden">
                <ManifoldLogo className="!px-0" />
              </span>
              <span className="ml-auto text-xs">← Classic</span>
            </div>
            <div className="text-ink-400 border-ink-300 flex items-center gap-2 truncate rounded-md border px-3 py-1.5 text-sm">
              <SearchIcon className="h-5 w-5 shrink-0" />
              <span className="truncate">
                Search markets, users, topics, and posts
              </span>
            </div>
            <HubCards />
            <LensBar
              lens="best"
              signedIn={false}
              topic={ALL_TOPICS}
              followedTopics={[]}
              filters={DEFAULT_FILTERS}
              layout={mobile ? 'list' : 'cards'}
              searching={false}
              onLens={noop}
              onTopic={noop}
              onFilters={noop}
              onLayout={noop}
              onYourTopics={noop}
            />
            <BrowseTopicsProvider>
              <div
                className={mobile ? 'flex flex-col' : 'grid grid-cols-2 gap-3'}
              >
                {rows?.map((m) => (
                  <Row contract={m} key={m.id} section="preview reference" />
                ))}
              </div>
            </BrowseTopicsProvider>
            {!rows?.length && (
              <p className="text-ink-700 text-sm">
                {rows === undefined
                  ? 'Loading current markets…'
                  : 'Markets unavailable. Reload to retry.'}
              </p>
            )}
          </div>
        </PreviewPage>
      </div>
    </QueryClientProvider>
  )
}
