import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as pagination from 'web/components/widgets/pagination'
import { ContractBetsTable } from './contract-bets-table'

const contract: any = {
  id: 'rain',
  mechanism: 'cpmm-multi-1',
  outcomeType: 'NUMBER',
  token: 'MANA',
  answers: ['0-10', '10-20', '20-30'].map((text, index) => ({
    id: text,
    text,
    index,
  })),
}
// 12 trades of M$101 to M$112, the newest first in the table. A trade on a
// range is one bet on each answer in it.
const bets: any[] = Array.from({ length: 12 }, (_, i) =>
  ['0-10', '10-20'].map((answerId) => ({
    id: `${i}-${answerId}`,
    betGroupId: `trade-${i}`,
    answerId,
    createdTime: i,
    outcome: 'YES',
    amount: (101 + i) / 2,
    shares: 200,
    probBefore: 0.3,
    probAfter: 0.4,
  }))
).flat()

test('each page of trades on a number market shows its own five', (t) => {
  const { useState } = React
  t.mock.method(pagination, 'Pagination', () => null)
  const amountsOnPage = (page: number) => {
    // Without a DOM there is nothing to click, so start on the page.
    const start = t.mock.method(React, 'useState', ((initial: unknown) =>
      useState(initial === 0 ? page : initial)) as typeof useState)
    const html = renderToStaticMarkup(
      <ContractBetsTable
        contract={contract}
        bets={bets}
        isYourBets
        contractMetric={{} as any}
        paginate
        defaultExpanded
      />
    )
    start.mock.restore()
    const text = html.replace(/<[^>]*>/g, ' ')
    return [...text.matchAll(/\b1[01]\d\b/g)].map(([amount]) => +amount)
  }
  assert.deepEqual(amountsOnPage(0), [112, 111, 110, 109, 108])
  assert.deepEqual(amountsOnPage(1), [107, 106, 105, 104, 103])
  assert.deepEqual(amountsOnPage(2), [102, 101])
})
