// What the perp trade panel says about the last order. From web/:
//   node -r ./test-register.cjs --test components/perps/perp-order-notice.test.tsx
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PerpContract } from 'common/contract'
import { PERP_PENDING_CLOSE_NOTICE, PerpOrder } from 'common/perps/orders'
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

const close: PerpOrder = {
  id: 'order',
  contractId: 'perp',
  status: 'pending',
  createdTime: Date.UTC(2026, 0, 5, 12),
  expiresTime: Date.UTC(2026, 0, 5, 13),
  reservedMana: 0,
  request: { kind: 'close', direction: 'long', fraction: 1 },
  result: null,
  error: null,
}

let order: PerpOrder | null
standIn({
  'web/hooks/use-user': {
    useUser: () => ({ id: 'me', balance: 1000 }),
    usePrivateUser: () => null,
  },
  'web/components/perps/use-perp-order': {
    usePerpOrder: () => ({ order, pending: order?.status === 'pending' }),
  },
})

afterEach(restoreModules)

test('only a close that is still waiting warns about the open position', async () => {
  const { PerpBetPanel } = await import('./perp-bet-panel')
  const panel = () =>
    renderToStaticMarkup(
      <PerpBetPanel
        contract={contract}
        initialDirection="long"
        positions={[]}
      />
    )
  order = close
  assert.ok(panel().includes(PERP_PENDING_CLOSE_NOTICE))
  order = { ...close, status: 'filled' }
  assert.ok(!panel().includes(PERP_PENDING_CLOSE_NOTICE))
  assert.ok(!panel().includes('Dismiss'))

  order = { ...close, status: 'expired' }
  assert.match(panel(), /Order did not fill.*Dismiss.*Placed Jan 5, 2026/)
})
