// Run with node --test backend/scripts/tests/post-comments.test.cjs
const assert = require('node:assert/strict')
const { test } = require('node:test')
const React = require('react')
const { createRoot } = require('react-dom/client')
const { JSDOM } = require('./runtime/node_modules/jsdom')
const { load } = require('./load-ts.cjs')

const { act } = React
const { window } = new JSDOM()
global.window = window
global.document = window.document
global.IS_REACT_ACT_ENVIRONMENT = true

function mount(t, getPostComment) {
  const router = { isReady: true, asPath: '' }
  const root = createRoot(document.createElement('div'))
  t.after(() => act(async () => root.unmount()))
  let state, subscription
  const { usePostComments } = load('web/hooks/use-post-comments.ts', {
    react: React,
    lodash: require('lodash'),
    './use-hash-in-url-page-router': load(
      'web/hooks/use-hash-in-url-page-router.ts',
      {
        react: React,
        'next/router': { useRouter: () => router },
      }
    ),
    'client-common/hooks/use-api-subscription': {
      useApiSubscription: (opts) => (subscription = opts),
    },
    'web/lib/supabase/comments': { getPostComment },
  })
  function Probe({ comments }) {
    state = usePostComments('post', comments)
    return null
  }
  return {
    async open(hash, comments = []) {
      router.asPath = '/post/discussion?nativePlatform=android' + hash
      await act(async () =>
        root.render(React.createElement(Probe, { comments }))
      )
      return state
    },
    async broadcast(comment) {
      await act(async () => subscription.onBroadcast({ data: { comment } }))
      return state
    },
  }
}

const parent = { postId: 'post', id: 'parent' }
const reply = { postId: 'post', id: 'reply', replyToCommentId: 'parent' }

test('a stale post loads the linked reply and its missing parent without a refresh', async (t) => {
  const calls = []
  const page = mount(t, async (postId, id) => {
    calls.push([postId, id])
    return [parent, reply].find((c) => c.id === id)
  })
  const state = await page.open('#reply#reply')
  assert.equal(state.highlightedCommentId, 'reply')
  assert.deepEqual(calls, [
    ['post', 'reply'],
    ['post', 'parent'],
  ])
  assert.deepEqual(new Set(state.comments), new Set([parent, reply]))
  const live = await page.broadcast(reply)
  assert.equal(live.comments.length, 2)
  assert.equal((await page.open('#parent')).highlightedCommentId, 'parent')
  assert.equal((await page.open('')).highlightedCommentId, undefined)
  assert.equal(calls.length, 2)
})

test('an orphaned reply needs only its parent and a complete thread needs no lookup', async (t) => {
  const calls = []
  const page = mount(t, async (_, id) => {
    calls.push(id)
    return parent
  })
  await page.open('', [reply])
  await page.open('#reply', [parent, reply])
  assert.deepEqual(calls, [])
  const state = await page.open('#reply', [reply])
  assert.deepEqual(calls, ['parent'])
  assert.equal(state.comments.length, 2)
})

test('switching the link ignores a late response for the previous comment', async (t) => {
  let finish
  const page = mount(t, () => new Promise((resolve) => (finish = resolve)))
  await page.open('#reply', [parent])
  await page.open('#parent', [parent])
  await act(async () => finish(reply))
  const state = await page.open('#parent', [parent])
  assert.equal(state.highlightedCommentId, 'parent')
  assert.deepEqual(Array.from(state.comments), [parent])
})
