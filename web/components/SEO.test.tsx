import assert from 'node:assert/strict'
import { test } from 'node:test'

import { HeadManagerContext } from 'next/dist/shared/lib/head-manager-context.shared-runtime'
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { SEO } from 'web/components/SEO'

// The tags a crawler gets for a page at `pathname`, which Next gives without
// its query, and as null when a dynamic route doesn't know its params yet.
const addresses = (pathname: string | null, url?: string) => {
  let head: ReactElement[] = []
  const manager = {
    mountedInstances: new Set(),
    updateHead: (tags: ReactElement[]) => (head = tags),
  }
  renderToStaticMarkup(
    <HeadManagerContext.Provider value={manager as any}>
      <PathnameContext.Provider value={pathname}>
        <SEO title="Title" description="Description" url={url} />
      </PathnameContext.Provider>
    </HeadManagerContext.Provider>
  )
  const html = renderToStaticMarkup(<>{head}</>)
  return {
    canonical: html.match(/rel="canonical" href="([^"]*)"/)?.[1],
    ogUrl: html.match(/property="og:url" content="([^"]*)"/)?.[1],
  }
}

test('a page is its own canonical address unless it names another', () => {
  const about = 'https://manifold.markets/about'
  assert.deepEqual(addresses('/about'), { canonical: about, ogUrl: about })

  const ai = 'https://manifold.markets/ai'
  assert.deepEqual(addresses('/ai/x', '/ai'), { canonical: ai, ogUrl: ai })
})

test('no address is given while the path is unknown', () => {
  assert.deepEqual(addresses(null), { canonical: undefined, ogUrl: undefined })
})
