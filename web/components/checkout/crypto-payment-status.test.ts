// What a buyer is told is left to pay. From web/:
//   node -r ./test-register.cjs --test components/checkout/crypto-payment-status.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CryptoPaymentStatus, getMissingDollars } from './crypto-payment-status'

const missing = (amountDollars: number, receivedDollars: number) =>
  getMissingDollars({
    id: 'order-1',
    status: 'processing',
    amountDollars,
    receivedDollars,
    manaAmount: null,
  })

test('says what is left, rounded up to a cent', () => {
  assert.equal(missing(10, 6), 4)
  assert.equal(missing(10, 6.123456), 3.88)
  assert.equal(missing(25, 0.1), 24.9)
})

test('nothing is left when nothing came yet, or it is within 1%', () => {
  assert.equal(missing(10, 0), 0)
  assert.equal(missing(10, 9.9), 0)
  assert.equal(missing(35, 34.65), 0)
  assert.equal(missing(35, 34.64), 0.36)
  assert.equal(missing(10, 10), 0)
  assert.equal(missing(10, 12), 0)
  assert.equal(missing(1000, 989), 11)
})

test('asks for the rest only until the buyer has sent it', () => {
  const show = (isMoreComing: boolean) =>
    renderToStaticMarkup(
      createElement(CryptoPaymentStatus, {
        payment: {
          orderId: 'order-1',
          order: {
            id: 'order-1',
            status: 'processing',
            amountDollars: 10,
            receivedDollars: 6,
            manaAmount: null,
          },
          error: undefined,
          isAsking: false,
          isReceived: true,
          isMoreComing,
        },
        onSent: () => {},
        onReopen: () => {},
        onCancel: () => {},
        onDone: () => {},
      })
    )
  assert.match(show(false), /\$4\.00 left to pay/)
  assert.match(show(true), /Waiting for your payment/)
  assert.doesNotMatch(show(true), /left to pay/)
})
