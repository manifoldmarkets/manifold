// Which market rows read the viewer's position. From web/:
//   node -r ./test-register.cjs --test components/contract/contracts-table.test.tsx
import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Contract } from 'common/contract'
import { restoreModules, standIn } from 'web/lib/native/test-page'

const contract = {
  id: 'c1',
  slug: 'a-market',
  question: 'Will it rain?',
  creatorUsername: 'someone',
  outcomeType: 'BINARY',
  mechanism: 'cpmm-1',
} as unknown as Contract
const columns = [
  { header: 'Action', width: 'w-12', content: () => <b>an action</b> },
]

let reads: string[] = []
let position: Record<string, unknown> | undefined

for (const ext of ['.svg', '.css']) {
  require.extensions[ext] = (module) => {
    module.exports = { __esModule: true, default: () => null }
  }
}
standIn({
  'web/hooks/use-saved-contract-metrics': {
    useSavedContractMetrics: (c: Contract) => {
      reads.push(c.id)
      return position
    },
  },
  'web/hooks/use-contract': { useLiveContract: (c: Contract) => c },
  'web/hooks/use-user': { useUser: () => ({ id: 'me' }) },
  'web/lib/service/analytics': { track: () => {} },
  'web/components/user/user-hovercard': { UserHovercard: () => null },
  'web/components/contract/contract-table-col-formats': {},
})
// Loaded after the stand-ins above, so it can't be a static import.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ContractRow } = require('./contracts-table') as {
  ContractRow: typeof import('./contracts-table').ContractRow
}

beforeEach(() => {
  reads = []
  position = undefined
})
after(restoreModules)

const actions = (html: string) => html.split('an action').length - 1

test('a row that shows no position does not read it', () => {
  const html = renderToStaticMarkup(
    <ContractRow contract={contract} columns={columns} />
  )
  assert.match(html, /Will it rain\?/)
  assert.equal(actions(html), 1)
  assert.deepEqual(reads, [])
})

test('a row that shows the position reads it once and shows it', () => {
  position = {
    payout: 1234,
    profit: 56,
    maxSharesOutcome: 'YES',
    totalShares: { YES: 789 },
  }
  const html = renderToStaticMarkup(
    <ContractRow contract={contract} columns={columns} showPosition />
  )
  assert.deepEqual(reads, ['c1'])
  for (const amount of ['1,234', '\\+[^<]*56', '789']) {
    assert.match(html, new RegExp(amount))
  }
  // In the hidden normal row, the phone row and the desktop row.
  assert.equal(actions(html), 3)
})

test('with no position yet, only the market shows', () => {
  const html = renderToStaticMarkup(
    <ContractRow contract={contract} columns={columns} showPosition />
  )
  assert.match(html, /Will it rain\?/)
  assert.equal(actions(html), 1)
})
