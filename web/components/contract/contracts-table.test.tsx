// Which market rows read the viewer's position. From web/:
//   node -r ./test-register.cjs --test components/contract/contracts-table.test.tsx
import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Contract } from 'common/contract'
import type { ContractMetric } from 'common/contract-metric'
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
let position: Partial<ContractMetric>[] | undefined
let arrivesLater = false

for (const ext of ['.svg', '.css']) {
  require.extensions[ext] = (module) => {
    module.exports = { __esModule: true, default: () => null }
  }
}
standIn({
  'web/hooks/use-saved-contract-metrics': {
    useAllSavedContractMetrics: (c: Contract) => {
      reads.push(c.id)
      const [loaded, setLoaded] = useState(!arrivesLater)
      if (!loaded) setLoaded(true)
      return loaded ? position : undefined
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
  arrivesLater = false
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
  position = [
    {
      answerId: null,
      payout: 1234,
      profit: 56,
      maxSharesOutcome: 'YES',
      totalShares: { YES: 789 },
    },
  ]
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

test('the position can arrive after the first render', () => {
  arrivesLater = true
  position = [
    { answerId: null, payout: 1234, profit: 56, totalShares: { YES: 789 } },
  ]
  // Like the traders column, whose content uses a hook.
  const Traders = () => <b>{useState('an action')[0]}</b>
  const html = renderToStaticMarkup(
    <ContractRow
      contract={contract}
      columns={[{ header: 'Traders', width: 'w-12', content: Traders }]}
      showPosition
    />
  )
  assert.equal(actions(html), 3)
})

test('YES on two answers that cannot both win is not added up', () => {
  const metric = (answerId: string | null, YES: number) => ({
    answerId,
    payout: 90,
    profit: 5,
    maxSharesOutcome: 'YES',
    totalShares: { YES },
  })
  position = [metric(null, 700), metric('a', 400), metric('b', 300)]
  const html = renderToStaticMarkup(
    <ContractRow
      contract={
        {
          ...contract,
          outcomeType: 'MULTIPLE_CHOICE',
          mechanism: 'cpmm-multi-1',
          shouldAnswersSumToOne: true,
          answers: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
        } as unknown as Contract
      }
      columns={columns}
      showPosition
    />
  )
  // On the phone row and on the desktop row.
  assert.equal(html.match(/>[^<]*400/g)?.length, 2)
  assert.doesNotMatch(html, />[^<]*700/)
})
