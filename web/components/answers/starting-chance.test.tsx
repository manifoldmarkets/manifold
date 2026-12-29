// Typing the starting chance of an answer. From web/:
//   node -r ./test-register.cjs --test components/answers/starting-chance.test.tsx
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import * as React from 'react'
import {
  mountComponent,
  openPage,
  settled,
  unmountAll,
} from 'web/lib/native/test-page'

let page: ReturnType<typeof openPage>
let box: React.InputHTMLAttributes<HTMLInputElement>
// What the market would be created with at this moment.
let chance: number

before(async () => {
  // Loaded before there is a page: some of it would ask more of the page than
  // this one has.
  const { AnswerProbInput } = await import('./multiple-choice-answers')
  page = openPage()
  await mountComponent(() => {
    const [prob, setProb] = React.useState(50)
    chance = prob
    // Runs the real box, but keeps it instead of drawing it.
    box = AnswerProbInput({ prob, onChange: setProb }).props.children[0].props
    return null
  })
})

after(async () => {
  await unmountAll()
  page.close()
})

const change = (value: string) =>
  settled(() => box.onChange?.({ target: { value } } as any))

// Types in the emptied box, and returns what it shows on the way.
const type = async (keys: string) => {
  await change('')
  const shown: unknown[] = []
  for (const key of keys) {
    await change(`${box.value}${key}`)
    shown.push(box.value)
  }
  return shown
}

test('a comma is a decimal point', async () => {
  assert.deepEqual(await type('7,5'), ['7', '7,', '7,5'])
  assert.equal(chance, 7.5)
  await settled(() => box.onBlur?.({} as any))
  assert.equal(box.value, '7.5')

  assert.deepEqual(await type('7.5'), ['7', '7.', '7.5'])
  assert.equal(chance, 7.5)
})

test('other keys do nothing', async () => {
  assert.deepEqual(await type('1,,.x2'), ['1', '1,', '1,', '1,', '1,', '1,2'])
  assert.equal(chance, 1.2)
})
