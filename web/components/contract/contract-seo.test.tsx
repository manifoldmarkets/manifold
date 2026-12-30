import assert from 'node:assert/strict'
import { test } from 'node:test'

import { HeadManagerContext } from 'next/dist/shared/lib/head-manager-context.shared-runtime'
import { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { Contract } from 'common/contract'
import { ContractSEO } from './contract-seo'

const getStructuredAnswer = (contract: Contract) => {
  let head: ReactElement<any>[] = []
  const manager = {
    mountedInstances: new Set(),
    updateHead: (tags: ReactElement<any>[]) => (head = tags),
  }
  renderToStaticMarkup(
    <HeadManagerContext.Provider value={manager as any}>
      <ContractSEO contract={contract} />
    </HeadManagerContext.Provider>
  )
  const page = head
    .filter((tag) => tag.props.type === 'application/ld+json')
    .map((tag) => JSON.parse(tag.props.dangerouslySetInnerHTML.__html))
    .find((data) => data['@type'] === 'QAPage')
  return page?.mainEntity.suggestedAnswer.text as string | undefined
}

const market = {
  slug: 'test',
  question: 'How many?',
  description: '',
  creatorName: 'Test Creator',
  creatorUsername: 'test',
  createdTime: Date.UTC(2026, 0, 1),
  mechanism: 'cpmm-1',
  // A probability of 25%
  pool: { YES: 300, NO: 100 },
  p: 0.5,
  prob: 0.25,
  uniqueBettorCount: 7,
  volume: 100,
  visibility: 'public',
}

test('a numeric market gives search engines its value, not its probability', () => {
  const contract = {
    ...market,
    outcomeType: 'PSEUDO_NUMERIC',
    min: 100,
    max: 500,
    isLogScale: false,
  } as unknown as Contract
  assert.equal(
    getStructuredAnswer(contract),
    'The current median estimate is 200 according to Manifold Markets prediction market (as of today).'
  )
})

test('a yes/no market still gives its chance', () => {
  const contract = { ...market, outcomeType: 'BINARY' } as unknown as Contract
  assert.match(getStructuredAnswer(contract) ?? '', /estimates a 25% chance/)
})
