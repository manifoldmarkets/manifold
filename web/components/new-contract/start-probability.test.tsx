// Typing the starting probability of a yes/no market. From web/:
//   node -r ./test-register.cjs --test components/new-contract/start-probability.test.tsx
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

const PREVIEW = 'web/components/new-contract/market-preview'
let page: ReturnType<typeof openPage>
let dialog: Props
// What the market would be created with at this moment.
let probability: number

beforeEach(async () => {
  // Loads what the preview imports before there is a page: some of it would
  // ask more of the page than this one has.
  await import('./market-preview')
  page = openPage()
  probability = 50
  // Keep what is shown instead of drawing it.
  standIn({
    'web/components/layout/row': { Row: () => null },
    'web/components/layout/modal': {
      Modal: (props: Props) => {
        dialog = props
        return null
      },
    },
  })
  reload(PREVIEW)
  const { BinaryProbabilitySection } = await import('./market-preview')
  const Form = () => {
    const [value, setValue] = React.useState(probability)
    probability = value
    return (
      <BinaryProbabilitySection
        probability={value}
        isEditable
        onProbabilityChange={setValue}
      />
    )
  }
  await mountComponent(Form)
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
  reload(PREVIEW)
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
const find = (matches: (props: Props) => boolean) =>
  search(dialog.children, matches) ?? assert.fail('not in the window')
const box = () => find((props) => props.type === 'number')
// Types over what is in the box, and returns what the box shows on the way.
const type = async (text: string) => {
  const shown: unknown[] = []
  for (let i = 1; i <= text.length; i++) {
    const target = { value: text.slice(0, i) }
    await settled(() => box().onChange({ target }))
    assert.ok(probability >= 5 && probability <= 95, `${probability}%`)
    shown.push(box().value)
  }
  return shown
}

test('the box shows what you type', async () => {
  assert.deepEqual(await type('30'), ['3', '30'])
  assert.equal(probability, 30)

  await settled(() => box().onChange({ target: { value: '' } }))
  assert.equal(box().value, '')
  assert.deepEqual(await type('72'), ['7', '72'])
  assert.equal(probability, 72)
})

test('a number out of range becomes the nearest one', async () => {
  assert.deepEqual(await type('100'), ['1', '10', '100'])
  assert.equal(probability, 95)
  await settled(() => box().onBlur())
  assert.equal(box().value, 95)

  // Without leaving the box: with a button beside it, or by closing the window.
  await type('3')
  assert.equal(probability, 5)
  await settled(() => find((props) => props.children === '+1').onClick())
  assert.equal(box().value, 6)

  await settled(() => dialog.setOpen(true))
  await type('3')
  await settled(() => dialog.setOpen(false))
  assert.equal(box().value, 5)
  assert.equal(probability, 5)
})
