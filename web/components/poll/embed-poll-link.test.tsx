// Inside a frame, the market's own page is the same embed again, so an embedded
// poll's links have to open a new tab. Run from web/:
//   node -r ./test-register.cjs --test components/poll/embed-poll-link.test.tsx
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PollContract } from 'common/contract'
import { restoreModules, standIn } from 'web/lib/native/test-page'

const contract = {
  id: 'p1',
  slug: 'which-one',
  creatorId: 'someone',
  creatorUsername: 'someone',
  creatorName: 'Someone',
  question: 'Which one?',
  outcomeType: 'POLL',
  mechanism: 'none',
  token: 'MANA',
  options: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({
    id,
    index: 0,
    text: id,
    votes: 1,
  })),
} as unknown as PollContract

standIn({
  'next/router': { useRouter: () => ({ isReady: true, query: {} }) },
  'web/hooks/use-contract': { useLiveContract: () => contract },
  'web/hooks/use-user': {
    useUser: () => null,
    usePrivateUser: () => null,
    useIsAuthorized: () => false,
    isBlocked: () => false,
  },
})
after(restoreModules)

test('the links of an embedded poll open a new tab', async () => {
  const page = await import('web/pages/embed/[username]/[contractSlug]')
  const html = renderToStaticMarkup(
    <page.default contract={contract} points={null} />
  )
  const links = html.match(/<a [^>]*>/g) ?? []
  assert.equal(links.length, 2)
  assert.match(html, /See 2 more options/)
  for (const link of links) assert.match(link, /target="_blank"/)
})
