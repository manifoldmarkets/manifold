// A mana link can be sent to people with no account, so its page has to open
// for them and offer a way in. From web/:
//   node -r ./test-register.cjs --test components/manalinks/claim-link.test.tsx
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import type { GetServerSidePropsContext } from 'next'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { restoreModules, standIn } from 'web/lib/native/test-page'

const link = {
  slug: 'abcd1234',
  creatorId: 'sender',
  expiresTime: null,
  maxUses: 1,
  amount: 100,
  message: 'from Riley',
}

let user: object | null
standIn({
  'next/router': { useRouter: () => ({}) },
  'web/components/layout/page': {
    Page: (props: { children: ReactNode }) => <>{props.children}</>,
  },
  'web/hooks/use-user': { useUser: () => user },
  'web/lib/supabase/admin-db': { initSupabaseAdmin: async () => ({}) },
  'web/lib/supabase/manalinks': {
    getManalink: async (slug: string) => (slug === link.slug ? link : null),
    getNumClaims: async () => 0,
  },
})

afterEach(restoreModules)

test('a signed-out visitor sees the link and can sign in or sign up', async () => {
  const { default: ClaimPage, getServerSideProps } = await import(
    'web/pages/link/[slug]'
  )
  const visit = (slug: string) =>
    getServerSideProps({
      params: { slug },
      query: {},
      req: { headers: {} },
    } as unknown as GetServerSidePropsContext)

  assert.deepEqual(await visit('abcd1234'), { props: { link, numClaims: 0 } })
  assert.deepEqual(await visit('unknown'), { notFound: true })

  const page = (numClaims = 0) =>
    renderToStaticMarkup(<ClaimPage link={link} numClaims={numClaims} />)
  user = null
  assert.match(page(), /from Riley/)
  assert.match(page(), /Sign in or sign up to claim<\/button>/)
  // Used up: nobody should make an account for it.
  assert.match(page(1), /disabled="">This link can no longer be claimed</)
  user = { id: 'reader', username: 'reader' }
  assert.match(page(), /Claim Ṁ100<\/button>/)
})
