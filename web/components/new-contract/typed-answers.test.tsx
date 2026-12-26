// What you typed as answers when you try another type of market. From web/:
//   node -r ./test-register.cjs --test components/new-contract/typed-answers.test.tsx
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
import { restoreMarketDraft } from './utils/linked-market-state'

type Props = Record<string, any>

const FORM_MODULES = [
  'web/lib/util/local',
  'web/hooks/use-persistent-local-state',
  'web/components/new-contract/new-contract-panel',
]
const COLORS = ['Red', 'Blue', 'Green', 'Yellow']
const BLANK = ['', '', '']
let page: ReturnType<typeof openPage>
// The form's sections as last drawn.
let sections: React.ReactNode[]

beforeEach(async () => {
  // Loads what the form imports before there is a page: some of it would ask
  // more of the page than this one has.
  await import('./new-contract-panel')
  page = openPage()
  Object.assign(page.document, { getElementById: () => null })
  standIn({
    // Runs the real form, but keeps its sections instead of drawing them.
    'web/components/layout/col': {
      Col: (props: Props) => {
        sections = [props.children]
        return null
      },
    },
    'web/components/widgets/editor': { useTextEditor: () => null },
    'web/hooks/use-group-supabase': { useListGroupsBySlug: () => null },
    'web/lib/service/analytics': { track: () => {} },
    'web/lib/api/api': {
      api: async (path: string) => (path === 'get-market-drafts' ? [] : {}),
      searchContracts: async () => [],
      getSimilarGroupsToContract: async () => ({ groups: [] }),
    },
  })
  reload(...FORM_MODULES)
  const { NewContractPanel } = await import('./new-contract-panel')
  const user: any = { id: 'me', balance: 1000, createdTime: 0 }
  await mountComponent(() => <NewContractPanel creator={user} />)
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
  reload(...FORM_MODULES)
})

// The props of the element on screen that has a `name` prop.
const having = (name: string): Props => {
  const search = (node: React.ReactNode): Props | undefined => {
    for (const child of React.Children.toArray(node)) {
      const props = (child as React.ReactElement<Props>).props
      const found = props && (name in props ? props : search(props.children))
      if (found) return found
    }
  }
  return search(sections) ?? assert.fail(name + ' is not on screen')
}
const answers = () =>
  having('onEditAnswers').data.answers.map((a: Props) => a.text)
const type = (texts: string[]) =>
  settled(() => having('onEditAnswers').onEditAnswers(texts))
// Chooses a type, and waits: the form moves the focus a moment later.
const choose = (outcomeType: string) =>
  settled(async () => {
    having('onSelectType').onSelectType(outcomeType, true)
    await new Promise((done) => setTimeout(done, 110))
  })

test('your answers are back after a look at other types', async () => {
  await choose('MULTIPLE_CHOICE')
  await type(COLORS)
  await choose('BINARY')
  assert.deepEqual(answers(), [])
  await choose('MULTIPLE_CHOICE')
  assert.deepEqual(answers(), COLORS)

  // Number and date markets have answers of their own.
  await choose('DATE')
  assert.deepEqual(answers(), [])
  await type(['2027', '2028'])
  await choose('BINARY')
  await choose('POLL')
  assert.deepEqual(answers(), COLORS)
})

test('answers you removed stay away', async () => {
  await choose('MULTIPLE_CHOICE')
  assert.deepEqual(answers(), BLANK)
  await type(COLORS)
  await choose('BINARY')
  await choose('MULTIPLE_CHOICE')
  await type(BLANK)
  await choose('BINARY')
  await choose('MULTIPLE_CHOICE')
  assert.deepEqual(answers(), BLANK)
})

test('a saved draft does not get the answers of the market before it', () => {
  const form: any = { outcomeType: 'BINARY', answers: [], typedAnswers: COLORS }
  const draft: any = { outcomeType: 'BINARY', answers: [] }
  assert.equal(restoreMarketDraft(form, draft).typedAnswers, undefined)
})
