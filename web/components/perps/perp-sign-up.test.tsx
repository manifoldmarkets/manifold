// Signed-out visitors get a way in from the perp trade panel. From web/:
//   node -r ./test-register.cjs --test components/perps/perp-sign-up.test.tsx
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PerpContract } from 'common/contract'
import { restoreModules, standIn } from 'web/lib/native/test-page'

const contract = {
  id: 'perp',
  token: 'MANA',
  oracleFeedId: 'btc-usd',
  oraclePrice: 100,
  poolLong: 1000,
  poolShort: 1000,
  maxLeverage: 10,
} as PerpContract

let user: object | null | undefined
standIn({
  'web/hooks/use-user': { useUser: () => user, usePrivateUser: () => null },
  'web/components/perps/use-perp-order': {
    usePerpOrder: () => ({ order: null, pending: false }),
  },
})

afterEach(restoreModules)

test('a signed-out visitor is asked to sign up, not shown a dead button', async () => {
  const { PerpBetPanel } = await import('./perp-bet-panel')
  const lastButton = () =>
    renderToStaticMarkup(
      <PerpBetPanel
        contract={contract}
        initialDirection="short"
        positions={[]}
      />
    )
      .split('<button')
      .pop() ?? ''

  user = null
  assert.match(lastButton(), /Sign up to trade/)
  assert.doesNotMatch(lastButton(), / disabled=/)

  // Before we know who it is, and once signed in, it is the order button.
  user = undefined
  assert.match(lastButton(), /Open short/)
  user = { id: 'me', balance: 1000 }
  assert.match(lastButton(), /Open short/)
  assert.doesNotMatch(lastButton(), / disabled=/)
})
