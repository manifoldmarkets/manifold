// A forum post's page: what it shows and saves after going on to another post,
// and after an edit was cancelled.
//
// The page needs a DOM: see the top of editor-mount.test.ts for where it comes
// from. Without it these tests are skipped. For this file alone, from web/:
//   node -r ./test-register.cjs --test components/editor/post-page-edit.test.tsx
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, type after, type mock } from 'node:test'
import type { Editor } from '@tiptap/core'
import * as subscription from 'client-common/hooks/use-api-subscription'
import type { ComponentProps, ReactNode } from 'react'
import { AuthContext, type AuthUser } from 'web/components/auth-context'
import * as postComments from 'web/components/top-level-posts/post-comments'
import * as api from 'web/lib/api/api'
import { settled, standIn } from 'web/lib/native/test-page'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime (see editor-mount.test.ts)'

// Parts of the page that these tests are not about.
const none = () => null
const inside = (props: { children?: ReactNode }) => <>{props.children}</>
standIn({
  'web/components/layout/page': { Page: inside },
  'web/components/SEO': { SEO: none },
  'web/components/JsonLd': { JsonLd: none },
  'web/components/contract/back-button': { BackButton: none },
  'web/components/contract/react-button': { ReactButton: none },
  'web/components/buttons/copy-link-button': { CopyLinkOrShareButton: none },
  'web/components/buttons/follow-post-button': { FollowPostButton: none },
  'web/components/widgets/user-link': { UserAvatarAndBadge: none },
  'web/hooks/use-save-referral': { useSaveReferral: none },
  'web/pages/payments': { PaymentsModal: none },
  'web/pages/404': { default: none },
})
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PostPage = require('web/pages/post/[slug]')
  .default as typeof import('web/pages/post/[slug]').default
type Props = ComponentProps<typeof PostPage>

const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})
const pageOf = (id: string): Props =>
  ({
    post: {
      id,
      slug: id,
      title: `Title of ${id}`,
      content: doc(`Text of ${id}`),
      creatorId: 'author',
      createdTime: 1,
      visibility: 'public',
    },
    creator: { id: 'author' },
    comments: [],
  } as unknown as Props)
const author = { user: { id: 'author' }, privateUser: {} } as AuthUser

const open = async (t: { mock: typeof mock; after: typeof after }) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { JSDOM } = require(jsdomPath)
  const { window } = new JSDOM('', { pretendToBeVisual: true })
  for (const name of [
    'document',
    'navigator',
    'Node',
    'Element',
    'HTMLElement',
    'MutationObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'window',
  ])
    Object.defineProperty(globalThis, name, {
      value: name === 'window' ? window : window[name],
      configurable: true,
    })
  // jsdom has no layout. The editor scrolls to the cursor when it opens.
  window.Range.prototype.getClientRects = () => []
  window.Range.prototype.getBoundingClientRect = () => ({})

  const sent: unknown[][] = []
  t.mock.method(api, 'api', async (...request: unknown[]) => {
    sent.push(request)
    return {}
  })
  let listener: { onBroadcast: (event: unknown) => void }
  t.mock.method(subscription, 'useApiSubscription', (options: any) => {
    listener = options
  })
  let comments: string[] = []
  t.mock.method(postComments, 'PostCommentsActivity', (props: any) => {
    comments = props.comments.map((c: { id: string }) => c.id)
    return null
  })
  const { createRoot } = await import('react-dom/client')
  const body: HTMLElement = window.document.body
  const root = createRoot(body)
  t.after(() => settled(() => root.unmount()))
  const press = (find: (button: HTMLButtonElement) => unknown) =>
    settled(() => [...body.querySelectorAll('button')].find(find)!.click())
  return {
    sent,
    comments: () => comments,
    commentArrives: (id: string) =>
      settled(() =>
        listener.onBroadcast({ data: { comment: { id, content: doc(id) } } })
      ),
    visit: (props: Props) =>
      settled(() =>
        root.render(
          <AuthContext.Provider value={author}>
            <PostPage {...props} />
          </AuthContext.Provider>
        )
      ),
    pressEdit: () => press((b) => b.querySelector('svg.inline')),
    press: (label: string) => press((b) => b.textContent === label),
    box: () =>
      body.querySelector<HTMLElement & { editor: Editor }>('[contenteditable]')!
        .editor,
  }
}

test('editing another post saves its own text', { skip }, async (t) => {
  const page = await open(t)
  await page.visit(pageOf('first'))
  await page.visit(pageOf('second'))
  await page.pressEdit()
  assert.equal(page.box().getText(), 'Text of second')
  await page.press('Save')
  assert.deepEqual(
    page.sent.find(([path]) => path === 'update-post'),
    [
      'update-post',
      {
        id: 'second',
        title: 'Title of second',
        content: doc('Text of second'),
      },
    ]
  )
})

test('new comments stay with their post', { skip }, async (t) => {
  const page = await open(t)
  await page.visit(pageOf('first'))
  await page.commentArrives('on the first')
  assert.deepEqual(page.comments(), ['on the first'])
  await page.visit(pageOf('second'))
  assert.deepEqual(page.comments(), [])
})

test('new data for the same post leaves an edit alone', { skip }, async (t) => {
  const page = await open(t)
  await page.visit(pageOf('first'))
  await page.commentArrives('on the first')
  await page.pressEdit()
  await settled(() => page.box().commands.setContent('Half an edit'))

  await page.visit(pageOf('first'))
  assert.equal(page.box().getText(), 'Half an edit')
  assert.deepEqual(page.comments(), ['on the first'])
})

test('Cancel puts the text back', { skip }, async (t) => {
  const page = await open(t)
  await page.visit(pageOf('first'))
  await page.pressEdit()
  await settled(() => page.box().commands.setContent('Not this after all'))
  await page.press('Cancel')
  await page.pressEdit()
  assert.equal(page.box().getText(), 'Text of first')
})
