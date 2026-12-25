// What the create form says one more answer costs. From web/:
//   node -r ./test-register.cjs --test components/new-contract/added-answer-cost.test.tsx
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import * as React from 'react'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type Props = Record<string, any>

const PREVIEW = 'web/components/new-contract/market-preview'
let page: ReturnType<typeof openPage>

beforeEach(async () => {
  // Loads what the preview imports before there is a page: some of it would
  // ask more of the page than this one has.
  await import('./market-preview')
  page = openPage()
})
afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
  reload(PREVIEW)
})

const elements = (nodes: React.ReactNode): React.ReactElement<Props>[] =>
  React.Children.toArray(nodes).flatMap((node) =>
    React.isValidElement<Props>(node)
      ? [node, ...elements(node.props.children)]
      : []
  )

const answers = (count: number, blank = 0) => [
  ...Array.from({ length: count }, (_, i) => ({ text: `Answer ${i + 1}` })),
  ...Array.from({ length: blank }, () => ({ text: '' })),
]
const oneWins = { shouldAnswersSumToOne: true, addAnswersMode: 'DISABLED' }

// The little price next to "Add answer", "Add bucket" or "Add threshold".
const shownCosts = async (data: Props) => {
  let sections: React.ReactNode
  standIn({
    // Runs the real preview, but keeps its sections instead of drawing them.
    'web/components/layout/col': {
      Col: (props: Props) => {
        sections = props.children
        return null
      },
    },
    'web/hooks/use-is-mobile': { useIsMobile: () => false },
  })
  reload(PREVIEW)
  const { MarketPreview } = await import('./market-preview')
  const props: any = {
    data: {
      question: '',
      visibility: 'public',
      min: 0,
      max: 50,
      minString: '2027',
      maxString: '2030',
      ...data,
    },
    user: { id: 'me', balance: 1000, createdTime: 0 },
    isEditable: true,
    onEditAnswers: () => {},
  }
  await mountComponent(() => <MarketPreview {...props} />)
  return elements(sections)
    .map((e) =>
      typeof e.type === 'function' && e.type.name === 'AddedAnswerCost'
        ? (e.type as (p: Props) => React.ReactElement<Props> | null)(e.props)
        : e
    )
    .map((e) => React.Children.toArray(e?.props.children).join(''))
    .filter((text) => text.startsWith('+'))
}

const cases: [string, Props, string[]][] = [
  [
    'the 11th answer at 10,000',
    {
      ...oneWins,
      outcomeType: 'MULTIPLE_CHOICE',
      liquidityTier: 10000,
      answers: answers(10),
    },
    ['+Ṁ1,000'],
  ],
  [
    'the 6th answer at 100',
    {
      ...oneWins,
      outcomeType: 'MULTIPLE_CHOICE',
      liquidityTier: 100,
      answers: answers(5),
    },
    ['+Ṁ25'],
  ],
  [
    'an answer the price has room for',
    {
      ...oneWins,
      outcomeType: 'MULTIPLE_CHOICE',
      liquidityTier: 100,
      answers: answers(3),
    },
    [],
  ],
  [
    'the same, with an "Other" that counts',
    {
      ...oneWins,
      addAnswersMode: 'ANYONE',
      outcomeType: 'MULTIPLE_CHOICE',
      liquidityTier: 100,
      answers: answers(3),
    },
    ['+Ṁ25'],
  ],
  [
    'blank rows, which do not count',
    {
      ...oneWins,
      outcomeType: 'MULTIPLE_CHOICE',
      liquidityTier: 100,
      answers: answers(2, 3),
    },
    [],
  ],
  [
    'the 10th numeric range at 1,000',
    {
      ...oneWins,
      outcomeType: 'MULTI_NUMERIC',
      liquidityTier: 1000,
      answers: answers(9),
    },
    ['+Ṁ100'],
  ],
  [
    'the 6th date threshold at 100',
    {
      shouldAnswersSumToOne: false,
      outcomeType: 'DATE',
      liquidityTier: 100,
      answers: answers(5),
    },
    ['+Ṁ25'],
  ],
  [
    'a poll',
    { outcomeType: 'POLL', liquidityTier: 100, answers: answers(5) },
    [],
  ],
]
for (const [name, data, expected] of cases) {
  test(`one more answer costs: ${name}`, async () => {
    assert.deepEqual(await shownCosts(data), expected)
  })
}
