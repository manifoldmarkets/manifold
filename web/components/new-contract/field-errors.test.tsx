// What the form says when Create is refused. From web/:
//   node -r ./test-register.cjs --test components/new-contract/field-errors.test.tsx
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import * as React from 'react'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type Props = Record<string, any>

const FORM_MODULES = [
  'web/lib/util/local',
  'web/hooks/use-persistent-local-state',
  'web/components/new-contract/market-preview',
  'web/components/new-contract/new-contract-panel',
]
let page: ReturnType<typeof openPage>
// The sections of the form, or of the preview inside it, as last drawn.
let sections: React.ReactNode
// The preview, once it is on screen, and what it scrolled to.
let preview: { rerender: () => Promise<void> } | undefined
let scrolledTo: string[]

beforeEach(async () => {
  // Loads what the form imports before there is a page: some of it would ask
  // more of the page than this one has.
  await import('./new-contract-panel')
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
  reload(...FORM_MODULES)
})

const openForm = async (form: Props) => {
  page = openPage({
    localStorage: {
      'new-contract-form': JSON.stringify({
        question: 'How many?',
        answers: [],
        selectedGroups: [],
        visibility: 'public',
        liquidityTier: 100,
        shouldAnswersSumToOne: true,
        addAnswersMode: 'DISABLED',
        closeDate: '2099-01-01',
        ...form,
      }),
    },
  })
  preview = undefined
  scrolledTo = []
  Object.assign(page.document, {
    querySelector: (selector: string) => ({
      scrollIntoView: () => void scrolledTo.push(selector),
    }),
    querySelectorAll: () => [],
  })
  standIn({
    // Runs the real form, but keeps its sections instead of drawing them.
    'web/components/layout/col': {
      Col: (props: Props) => {
        sections = props.children
        return null
      },
    },
    'web/components/widgets/editor': { useTextEditor: () => null },
    'web/hooks/use-group-supabase': { useListGroupsBySlug: () => null },
    'web/hooks/use-is-mobile': { useIsMobile: () => false },
    'web/lib/service/analytics': { track: () => {} },
    'web/lib/api/api': {
      api: async (path: string) => (path === 'get-market-drafts' ? [] : {}),
      // Never answers: that would be after the test.
      searchContracts: () => new Promise(() => {}),
      getSimilarGroupsToContract: async () => ({ groups: [] }),
    },
  })
  reload(...FORM_MODULES)
  const { NewContractPanel } = await import('./new-contract-panel')
  const user: any = { id: 'me', balance: 1000, createdTime: 0 }
  await mountComponent(() => <NewContractPanel creator={user} />)
}

const elements = (nodes: React.ReactNode): React.ReactElement<Props>[] =>
  React.Children.toArray(nodes).flatMap((node) =>
    React.isValidElement<Props>(node)
      ? [node, ...elements(node.props.children)]
      : []
  )
const having = (name: string) =>
  elements(sections).find((e) => name in e.props)?.props ??
  assert.fail(name + ' is not on screen')

// Draws the preview, which is where the fields are, as the form has it now.
// Returns its alerts.
const alerts = async () => {
  const form = sections
  const { MarketPreview } = await import('./market-preview')
  if (preview) await preview.rerender()
  else
    preview = await mountComponent(() => (
      <MarketPreview {...(having('onEditQuestion') as any)} />
    ))
  const drawn = elements(sections).map((e) =>
    typeof e.type === 'function' && e.type.name === 'FieldError'
      ? (e.type as (props: Props) => React.ReactElement<Props> | null)(e.props)
      : e
  )
  sections = form
  return drawn.flatMap((e) =>
    e?.props.role === 'alert' ? [e.props.children] : []
  )
}
const pressCreate = () => settled(() => void having('onSubmit').onSubmit())

const refused: [string, Props, string[]][] = [
  [
    'no title',
    { outcomeType: 'BINARY', question: '' },
    ['Question is required'],
  ],
  [
    'a long description',
    { outcomeType: 'BINARY', description: { text: 'x'.repeat(16000) } },
    ['Description is too long. Please shorten it.'],
  ],
  [
    'no title and no answers',
    { outcomeType: 'MULTIPLE_CHOICE', question: '', answers: ['', ''] },
    ['Question is required', 'At least 2 answers are required'],
  ],
  [
    'a poll with one option',
    { outcomeType: 'POLL', answers: ['Yes', ''] },
    ['At least 2 non-empty answers are required'],
  ],
  [
    'a minimum above the maximum',
    { outcomeType: 'MULTI_NUMERIC', min: 100, max: 20 },
    ['Max must be greater than min'],
  ],
  [
    'no numeric ranges',
    { outcomeType: 'MULTI_NUMERIC', min: 0, max: 20 },
    ['At least 2 ranges are required'],
  ],
  ['no dates', { outcomeType: 'DATE' }, ['Start and end dates are required']],
]
for (const [name, form, expected] of refused) {
  test(`Create says what is wrong: ${name}`, async () => {
    await openForm(form)
    assert.deepEqual(await alerts(), [])
    await pressCreate()
    assert.deepEqual(await alerts(), expected)
  })
}

test('it stops saying so once that is fixed, however it was', async () => {
  await openForm({ outcomeType: 'MULTIPLE_CHOICE', answers: ['', ''] })
  await pressCreate()
  assert.deepEqual(await alerts(), ['At least 2 answers are required'])
  // With an "Other" answer, none has to be typed.
  await settled(() => having('choicesMap').setChoice('ANYONE'))
  assert.deepEqual(await alerts(), [])
})

test('the sentence follows the form', async () => {
  await openForm({
    outcomeType: 'MULTIPLE_CHOICE',
    answers: ['', ''],
    shouldAnswersSumToOne: false,
  })
  await pressCreate()
  assert.deepEqual(await alerts(), ['At least 2 answers are required'])
  await settled(() => having('choicesMap').setChoice('ANYONE'))
  assert.deepEqual(await alerts(), ['At least 1 answer is required'])
})

test('it scrolls to what is wrong, but not while that is being fixed', async () => {
  await openForm({
    outcomeType: 'MULTIPLE_CHOICE',
    question: '',
    answers: ['', ''],
    closeDate: undefined,
  })
  await alerts()
  await pressCreate()
  await alerts()
  assert.deepEqual(scrolledTo, ['#market-preview-title-input'])

  await settled(() => having('onEditQuestion').onEditQuestion('Who will win?'))
  await alerts()
  // The date can arrive by itself, once the title is there.
  await settled(() =>
    having('setCloseDate').setCloseDate(new Date('2099-01-01'))
  )
  assert.deepEqual(await alerts(), ['At least 2 answers are required'])
  assert.deepEqual(scrolledTo, ['#market-preview-title-input'])

  await pressCreate()
  await alerts()
  assert.deepEqual(scrolledTo, [
    '#market-preview-title-input',
    '#answers-section',
  ])
})

test('it scrolls to the ranges when the close date is missing too', async () => {
  await openForm({ outcomeType: 'MULTI_NUMERIC', closeDate: undefined })
  await pressCreate()
  assert.deepEqual(await alerts(), ['Min and max values are required'])
  assert.deepEqual(scrolledTo, ['#date-range-section'])
})
