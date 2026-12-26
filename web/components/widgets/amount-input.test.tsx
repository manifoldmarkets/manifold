import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as inputModule from './input'
import { AmountInput } from './amount-input'

// Stands in for the text field, to get hold of the handlers it is given.
let field: any
Object.assign(inputModule, {
  Input: (props: any) => {
    field = props
    return null
  },
})

type Options = Partial<ComponentProps<typeof AmountInput>>

const amountFor = (text: string, options: Options = {}) => {
  let amount: number | undefined
  renderToStaticMarkup(
    <AmountInput
      amount={undefined}
      onChangeAmount={(a) => (amount = a)}
      {...options}
    />
  )
  field.onChange({ target: { value: text } })
  return amount
}

test('letters, signs and separators are dropped from a whole amount', () => {
  assert.equal(amountFor('25'), 25)
  assert.equal(amountFor('1,000'), 1000)
  assert.equal(amountFor('M100'), 100)
  assert.equal(amountFor('fun20'), 20)
  assert.equal(amountFor('-7'), 7)
  assert.equal(amountFor('abc'), undefined)
})

test('a decimal in a whole amount box does not make it 10 times larger', () => {
  assert.equal(amountFor('10.6'), 10)
  assert.equal(amountFor('10.'), 10)
  assert.equal(amountFor('.5'), undefined)
  assert.equal(amountFor('280.7', { amount: 280.78 }), 280)
})

test('a minus sign is kept only where negative amounts are allowed', () => {
  assert.equal(amountFor('-7', { allowNegative: true }), -7)
  assert.equal(amountFor('a-7', { allowNegative: true }), -7)
})

test('a decimal amount keeps its point, and 1e3 is 1000', () => {
  assert.equal(amountFor('1.5', { allowFloat: true }), 1.5)
  assert.equal(amountFor('1e3', { allowFloat: true }), 1000)
})

test("the caller's key handler runs, and the arrow keys still step by 5", () => {
  const keys: string[] = []
  const amounts: (number | undefined)[] = []
  renderToStaticMarkup(
    <AmountInput
      amount={30}
      onChangeAmount={(a) => amounts.push(a)}
      onKeyDown={(e) => keys.push(e.key)}
    />
  )
  for (const key of ['Enter', 'Escape', 'ArrowUp', 'ArrowDown'])
    field.onKeyDown({ key })
  assert.deepEqual(keys, ['Enter', 'Escape', 'ArrowUp', 'ArrowDown'])
  assert.deepEqual(amounts, [35, 25])
})
