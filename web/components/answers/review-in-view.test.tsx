// "Review & Submit" under a list of answers to resolve or unresolve. From web/:
//   node -r ./test-register.cjs --test components/answers/review-in-view.test.tsx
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

const contract = {
  id: 'market',
  creatorId: 'me',
  question: 'Which of these will happen?',
  answers: ['Red', 'Green', 'Blue'].map((text, index) => ({
    id: text,
    text,
    index,
    prob: 0.5,
  })),
}

const PANEL = 'web/components/answers/answer-resolve-panel'
let page: ReturnType<typeof openPage>
let shown: React.ReactNode
let broughtIntoView: ScrollIntoViewOptions[]

beforeEach(async () => {
  // Loads what the panels import before there is a page: some of it would ask
  // more of the page than this one has.
  await import('./answer-resolve-panel')
  page = openPage()
  broughtIntoView = []
  standIn({
    // Keeps what the panel shows instead of drawing it.
    'web/components/widgets/gradient-container': {
      GradientContainer: (props: Props) => props.children,
    },
    'web/components/layout/col': {
      Col: React.forwardRef((props: Props, ref) => {
        shown = props.children
        React.useImperativeHandle(ref, () => ({
          scrollIntoView: (options: ScrollIntoViewOptions) =>
            void broughtIntoView.push(options),
        }))
        return null
      }),
    },
    'web/hooks/use-user': { useUser: () => ({ id: 'me' }) },
    'web/hooks/use-admin': { useAdmin: () => false },
  })
  reload(PANEL)
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
  reload(PANEL)
})

// The first element inside `nodes` that `matches`, looked for in depth.
const search = (
  nodes: React.ReactNode,
  matches: (props: Props) => boolean
): Props | undefined => {
  for (const child of React.Children.toArray(nodes)) {
    const props = (child as React.ReactElement<Props>).props
    const found =
      props && (matches(props) ? props : search(props.children, matches))
    if (found) return found
  }
}
const find = (matches: (props: Props) => boolean) => search(shown, matches)
const button = (label: string) =>
  find((p) => !!p.onClick && p.children === label) ??
  assert.fail(`no "${label}" button`)

for (const [name, choose] of [
  [
    'IndependentAnswersResolvePanel',
    () => find((p) => p.onSelectResolution)?.onSelectResolution('Blue', 'YES'),
  ],
  [
    'IndependentAnswersUnresolvePanel',
    () => find((p) => p.onToggle)?.onToggle('Blue'),
  ],
] as const) {
  test(`${name} brings the review into view`, async () => {
    const Panel = (await import('./answer-resolve-panel'))[
      name
    ] as React.FunctionComponent<any>
    await mountComponent(() => (
      <Panel contract={contract} onClose={() => {}} show />
    ))
    await settled(choose)
    assert.equal(button('Review & Submit').disabled, false)
    assert.deepEqual(broughtIntoView, [])

    await settled(() => button('Review & Submit').onClick())
    assert.ok(button('Back'))
    assert.deepEqual(broughtIntoView, [{ block: 'nearest' }])

    // Not when you go back to the list, and again at the next review.
    await settled(() => button('Back').onClick())
    assert.equal(broughtIntoView.length, 1)
    await settled(() => button('Review & Submit').onClick())
    assert.equal(broughtIntoView.length, 2)
  })
}
