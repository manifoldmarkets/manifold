// node:test suite for matching the app shell's store review answer to the
// question this page asked. In CI it runs through store-review-request.test.cjs
// (root `yarn test:web-native`). By itself, from web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test lib/native/store-review-request.test.ts

import { beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'

import {
  askForStoreReview,
  shellNeverSendsReasonBack,
  takeReviewRequest,
} from './store-review-request'

const T0 = Date.UTC(2026, 10, 21)

// Asks, with a transport that sends, and returns the reason as it was sent.
const ask = (reason: string, now = T0, marker?: string) => {
  let sentAs = ''
  const asked = askForStoreReview(
    reason,
    (sent) => {
      sentAs = sent
      return true
    },
    now,
    marker
  )
  assert.equal(asked, true)
  return sentAs
}

beforeEach(() => {
  // Forget whatever the previous test left on record.
  takeReviewRequest(undefined, Number.MAX_SAFE_INTEGER)
})

describe('asking', () => {
  it('sends the reason with a value of its own after it', () => {
    const sentAs = ask('win-bet', T0, 'marker-1')
    assert.equal(sentAs, 'win-bet#marker-1')
  })

  it('makes a new value for every question', () => {
    const first = ask('win-bet')
    const second = ask('win-bet')
    assert.match(first, /^win-bet#.{16}$/)
    assert.match(second, /^win-bet#.{16}$/)
    assert.notEqual(first, second)
  })

  it('puts nothing on record when the message could not be sent', () => {
    const sent: string[] = []
    const asked = askForStoreReview(
      'win-bet',
      (sentAs) => {
        sent.push(sentAs)
        return false
      },
      T0
    )
    assert.equal(asked, false)
    assert.equal(sent.length, 1)
    assert.equal(takeReviewRequest(sent[0], T0 + 500), null)
  })
})

describe('an answer that says which question it answers', () => {
  it('is taken when it is this page’s, with the reason the page gave', () => {
    const sentAs = ask('win-bet')
    assert.equal(takeReviewRequest(sentAs, T0 + 500), 'win-bet')
  })

  it('is taken once', () => {
    const sentAs = ask('win-bet')
    assert.equal(takeReviewRequest(sentAs, T0 + 500), 'win-bet')
    assert.equal(takeReviewRequest(sentAs, T0 + 600), null)
  })

  it('is left alone when it is somebody else’s, and the page’s own is still taken after it', () => {
    const sentAs = ask('win-bet')
    for (const theirs of [
      'chosen-by-someone-else',
      // The page's reason, guessed, without the value sent after it.
      'win-bet',
      'win-bet#',
      'win-bet#guess',
      sentAs + 'x',
      '',
    ]) {
      assert.equal(takeReviewRequest(theirs, T0 + 100), null, theirs)
    }
    assert.equal(takeReviewRequest(sentAs, T0 + 500), 'win-bet')
  })

  it('does not answer a later question', () => {
    const first = ask('win-bet', T0)
    const second = ask('shop-order', T0 + 100)
    assert.equal(takeReviewRequest(first, T0 + 200), null)
    assert.equal(takeReviewRequest(second, T0 + 300), 'shop-order')
  })

  it('is too late after 30 seconds, and the question is then forgotten', () => {
    const sentAs = ask('win-bet')
    assert.equal(takeReviewRequest(sentAs, T0 + 30_001), null)
    assert.equal(takeReviewRequest(sentAs, T0 + 500), null)
  })

  it('still counts at the very end of the 30 seconds', () => {
    const sentAs = ask('win-bet')
    assert.equal(takeReviewRequest(sentAs, T0 + 30_000), 'win-bet')
  })
})

describe('an answer that does not say which question it answers', () => {
  it('leaves the request pending for the exact marker', () => {
    const sentAs = ask('win-bet')
    for (const sentBack of [
      undefined,
      null,
      42,
      false,
      { reason: sentAs },
      [sentAs],
    ]) {
      assert.equal(takeReviewRequest(sentBack, T0 + 100), null)
    }
    assert.equal(takeReviewRequest(sentAs, T0 + 500), 'win-bet')
  })

  it('is nothing to take when the page asked nothing', () => {
    assert.equal(takeReviewRequest(undefined, T0), null)
    assert.equal(takeReviewRequest('win-bet', T0), null)
  })
})

describe('shellNeverSendsReasonBack', () => {
  it('is true for app versions before 2.0.71', () => {
    for (const version of ['2.0.70', '2.0.7', '2.0.0', '2.0', '2', '1.99.99'])
      assert.equal(shellNeverSendsReasonBack(version), true, version)
  })

  it('is false from 2.0.71 on, and for anything it cannot read', () => {
    for (const version of [
      '2.0.71',
      '2.0.72',
      '2.0.999',
      '2.1.0',
      '2.1',
      '2.10.0',
      '3',
      '',
      'abc',
      '2.0.70-beta',
      'v2.0.70',
      ' 2.0.70',
      undefined,
      null,
      2,
    ])
      assert.equal(shellNeverSendsReasonBack(version), false, String(version))
  })
})
