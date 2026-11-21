// node:test suite for matching the app shell's store review answer to a
// question this page asked. From web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test lib/native/store-review-request.test.ts

import { beforeEach, test } from 'node:test'
import * as assert from 'node:assert/strict'

import { noteReviewRequested, takeReviewRequest } from './store-review-request'

const T0 = Date.UTC(2026, 10, 21)

beforeEach(() => {
  takeReviewRequest()
})

test('there is nothing to take when the page asked nothing', () => {
  assert.equal(takeReviewRequest(T0), null)
})

test('an answer in time gets the reason the page gave', () => {
  noteReviewRequested('win-bet', T0)
  assert.equal(takeReviewRequest(T0 + 500), 'win-bet')
})

test('each question is answered once', () => {
  noteReviewRequested('win-bet', T0)
  assert.equal(takeReviewRequest(T0 + 500), 'win-bet')
  assert.equal(takeReviewRequest(T0 + 600), null)
})

test('a later question replaces an earlier unanswered one', () => {
  noteReviewRequested('win-bet', T0)
  noteReviewRequested('shop-order', T0 + 100)
  assert.equal(takeReviewRequest(T0 + 200), 'shop-order')
  assert.equal(takeReviewRequest(T0 + 300), null)
})

test('an answer that comes too late is not matched, and clears the question', () => {
  noteReviewRequested('win-bet', T0)
  assert.equal(takeReviewRequest(T0 + 30_001), null)
  assert.equal(takeReviewRequest(T0 + 30_002), null)
})

test('an answer at the very end of the window still counts', () => {
  noteReviewRequested('win-bet', T0)
  assert.equal(takeReviewRequest(T0 + 30_000), 'win-bet')
})
