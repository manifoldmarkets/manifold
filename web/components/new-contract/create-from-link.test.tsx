// Opening the create form from a link that fills it in. From web/:
//   node -r ./test-register.cjs --test components/new-contract/create-from-link.test.tsx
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
import { useAsyncData } from 'web/hooks/use-async-data'

type Props = Record<string, any>

const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})
const cat = {
  question: 'Will my cat open the fridge?',
  outcomeType: 'BINARY',
  description: doc('Resolves YES if I film the cat.'),
  answers: [],
  selectedGroups: [],
  visibility: 'public',
  liquidityTier: 100,
}

let page: ReturnType<typeof openPage>
let Panel: React.FunctionComponent<any>
// The form's sections as last drawn, and the description box.
let sections: React.ReactNode[]
const listGroups = async (slugs: string[]) => slugs.map((id) => ({ id }))
let editor: {
  state: { doc: unknown }
  getJSON: () => unknown
  [k: string]: any
}

const FORM_MODULES = [
  'web/lib/util/local',
  'web/hooks/use-persistent-local-state',
  'web/components/new-contract/new-contract-panel',
]

beforeEach(async () => {
  // Loads what the form imports before there is a page: some of it would ask
  // more of the page than this one has.
  await import('./new-contract-panel')
  sections = []
  page = openPage({
    localStorage: { 'new-contract-form': JSON.stringify(cat) },
  })
  editor = {
    state: { doc: cat.description },
    getJSON: () => editor.state.doc,
    extensionManager: { extensions: [] },
    view: { dispatch: () => {} },
    commands: { clearContent: () => void (editor.state = { doc: '' }) },
  }
  standIn({
    // Runs the real form, but keeps its sections instead of drawing them.
    'web/components/layout/col': {
      Col: (props: Props) => {
        sections = [props.children]
        return null
      },
    },
    // The form waits for the user, so it is never the first thing drawn.
    'web/hooks/use-is-client': { useIsClient: () => true },
    'web/components/widgets/editor': {
      // Not there the first time.
      useTextEditor: () => {
        const [isReady, setIsReady] = React.useState(false)
        React.useEffect(() => setIsReady(true), [])
        return isReady ? editor : null
      },
    },
    'web/components/editor/utils': {
      setStoredContent: (_: unknown, content: unknown) =>
        void (editor.state = { doc: content }),
    },
    'web/hooks/use-group-supabase': {
      useListGroupsBySlug: (slugs: string[]) =>
        useAsyncData(slugs.length > 0 ? slugs : undefined, listGroups),
    },
    'web/lib/service/analytics': { track: () => {} },
    'web/lib/api/api': {
      api: async (path: string) => (path === 'get-market-drafts' ? [] : {}),
      // Never answers: that would be after the test.
      searchContracts: () => new Promise(() => {}),
      getSimilarGroupsToContract: async () => ({ groups: [] }),
    },
  })
  reload(...FORM_MODULES)
  Panel = (await import('./new-contract-panel')).NewContractPanel
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
  reload(...FORM_MODULES)
})

const user = { id: 'me', balance: 1000, createdTime: 0 }
// Opens the form in a tab: again after a reload, or on Back.
const open = async (link: Props) => {
  await unmountAll()
  let params: Props = {}
  const form = await mountComponent(() => (
    <Panel creator={user} params={params} />
  ))
  // The page only knows its address after it was drawn once.
  params = link
  await form.rerender()
}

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
const title = () => having('onEditQuestion').data.question
const edit = (text: string) =>
  settled(() => having('onEditQuestion').onEditQuestion(text))
const chosenTopics = () =>
  having('selectedGroups').selectedGroups.map((g: Props) => g.id)

const game = {
  q: 'Arsenal vs Chelsea: ',
  description: '',
  closeTime: 4e12,
  groupSlugs: ['soccer'],
  rand: 'game1',
}
const copy = {
  ...game,
  q: 'Will it rain?',
  description: JSON.stringify(doc('Copied rules')),
  rand: 'copy1',
}

test('a link without a description clears the one written before', async () => {
  await open(game)
  assert.equal(title(), game.q)
  assert.equal(editor.state.doc, '')
  assert.deepEqual(chosenTopics(), ['soccer'])
})

test('changes to a form from a link are still there after a reload', async () => {
  await open(copy)
  assert.deepEqual(editor.state.doc, doc('Copied rules'))
  await edit('My version')
  await settled(() => having('onUpdateGroups').onUpdateGroups([]))
  // The box saves its text apart from the form, and another tab may have too.
  editor.state = { doc: cat.description }
  await open(copy)
  assert.equal(title(), 'My version')
  assert.deepEqual(editor.state.doc, doc('Copied rules'))
  assert.deepEqual(chosenTopics(), [])
})

test('a reload shows the form of this tab, not of another one', async () => {
  await open(copy)
  await edit('My version')
  await open(game)
  await edit('Another version')
  // Without the changes, as only one form is saved.
  await open(copy)
  assert.equal(title(), copy.q)
  assert.deepEqual(editor.state.doc, doc('Copied rules'))
})

test('a link fills in the form again once that was used or reset', async () => {
  await open(game)
  await edit('My version')
  await settled(() => having('onReset').onReset())
  await open(game)
  assert.equal(title(), game.q)
  await edit('My version')
  // Creating the market removes the form.
  localStorage.removeItem('new-contract-form')
  await open(game)
  assert.equal(title(), game.q)
})

test('a draft loaded over a link is still there after a reload', async () => {
  await open(game)
  const data = { ...cat, question: 'From a draft' }
  await settled(() => having('loadDraftFromDb').loadDraftFromDb({ data }))
  await open(game)
  assert.equal(title(), 'From a draft')
  assert.deepEqual(editor.state.doc, cat.description)
  assert.deepEqual(chosenTopics(), [])
})

test('without a link the form is as you left it', async () => {
  await open({})
  assert.equal(title(), cat.question)
  assert.deepEqual(editor.state.doc, cat.description)
})
