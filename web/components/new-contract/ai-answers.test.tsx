// AI answers that arrive while you type your own. From web/:
//   node -r ./test-register.cjs --test components/new-contract/ai-answers.test.tsx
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
  'web/components/new-contract/new-contract-panel',
]
let page: ReturnType<typeof openPage>
// The form's sections as last drawn, and what sends the AI's answers.
let sections: React.ReactNode[]
let sendAnswers: (answers: string[]) => void

beforeEach(async () => {
  // Loads what the form imports before there is a page: some of it would ask
  // more of the page than this one has.
  await import('./new-contract-panel')
  const form = {
    question: 'Which color wins?',
    outcomeType: 'MULTIPLE_CHOICE',
    answers: ['', '', ''],
    selectedGroups: [],
    visibility: 'public',
    liquidityTier: 100,
    shouldAnswersSumToOne: true,
    addAnswersMode: 'DISABLED',
  }
  page = openPage({
    localStorage: { 'new-contract-form': JSON.stringify(form) },
  })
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
      api: (path: string) =>
        path === 'generate-ai-answers'
          ? new Promise((resolve) => {
              sendAnswers = (answers) =>
                resolve({ answers, addAnswersMode: 'DISABLED' })
            })
          : Promise.resolve(path === 'get-market-drafts' ? [] : {}),
      // Never answers: that would be after the test.
      searchContracts: () => new Promise(() => {}),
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
const preview = () => having('onEditAnswers')
const answers = () => preview().data.answers.map((a: Props) => a.text)

test('answers typed while the AI thinks are kept, where they are', async () => {
  await settled(() => void preview().onGenerateAnswers())
  await settled(() => preview().onEditAnswers(['', 'Blue', '']))
  await settled(() => sendAnswers(['Red', 'Green', 'Teal']))
  assert.deepEqual(answers(), ['Red', 'Blue', 'Green', 'Teal'])

  // Nothing blank to fill: they go at the end.
  await settled(() => void preview().onGenerateAnswers())
  await settled(() => sendAnswers(['Mauve']))
  assert.deepEqual(answers(), ['Red', 'Blue', 'Green', 'Teal', 'Mauve'])
})

test('an answer you typed is not added again', async () => {
  await settled(() => void preview().onGenerateAnswers())
  await settled(() => preview().onEditAnswers(['Red', 'Blue ', '']))
  await settled(() => sendAnswers(['red', 'Blue', 'Green', 'Teal']))
  assert.deepEqual(answers(), ['Red', 'Blue ', 'Green', 'Teal'])
})

test('they are not added to another type of market', async () => {
  await settled(() => void preview().onGenerateAnswers())
  await settled(() => preview().onSwitchMarketType('MULTI_NUMERIC', true))
  // The form moves the focus to the title a moment later.
  await settled(() => new Promise((done) => setTimeout(done, 150)))
  await settled(() => sendAnswers(['Red', 'Green']))
  assert.deepEqual(answers(), [])
})
