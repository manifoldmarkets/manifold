// Uses the amount menu of the activity page, in the jsdom that
// components/editor/editor-mount.test.ts uses (its top says how to install it).
// From web/: node -r ./test-register.cjs --test components/site-activity.test.tsx
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  reload,
  restoreModules,
  settled,
  standIn,
} from 'web/lib/native/test-page'
import type { DropdownItem } from './widgets/dropdown-menu'

const jsdomPath = join(
  __dirname,
  '../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime'

let requests: { amount?: number; answer: () => Promise<void> }[] = []
// The lists stay empty, so nothing that draws an item is needed.
const empty = { bets: [], comments: [], newContracts: [], relatedContracts: [] }
standIn({
  'web/lib/api/api': {
    api: (_path: string, props: { minBetAmount?: number }) =>
      new Promise((resolve) =>
        requests.push({
          amount: props.minBetAmount,
          answer: () => settled(() => resolve({ ...empty })),
        })
      ),
  },
  // Every item of every menu, always open.
  'web/components/widgets/dropdown-menu': {
    __esModule: true,
    default: ({ items }: { items: DropdownItem[] }) =>
      items.map(({ name, onClick }, i) => (
        <button key={i} onClick={onClick}>
          {name}
        </button>
      )),
  },
  'web/lib/service/analytics': { track: () => {} },
  'web/hooks/use-user': { useUser: () => null, usePrivateUser: () => null },
  'next/router': { useRouter: () => ({}) },
  'web/components/topics/topic-selector': {
    useSearchGroups: () => ({ searchedGroups: [] }),
  },
  'web/hooks/use-user-supabase': {},
  'web/hooks/use-saved-contract-metrics': {},
  'web/components/comments/comment-actions': {},
  'web/components/contract/contract-mention': {},
  'web/components/contract/feed-contract-card': {},
  'web/components/feed/feed-bets': {},
  'web/components/user/user-hovercard': {},
  'web/components/widgets/avatar': {},
  'web/components/widgets/editor': {},
  'web/components/widgets/user-link': {},
})
after(restoreModules)

/** Opens the page on trades of M$1000 or more, already loaded. */
async function openPage(t: { after: (fn: () => unknown) => void }) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { JSDOM } = require(jsdomPath)
  const { window } = new JSDOM('<!doctype html><div id="page"></div>', {
    url: 'https://localhost/',
  })
  const { document, localStorage } = window
  localStorage.setItem(
    'site-activity-state-3',
    JSON.stringify({
      selectedTopics: [],
      types: ['bets', 'limit-orders'],
      minBetAmount: 1000,
      filterMode: 'custom-topics',
    })
  )
  // Storage is read as the page's code loads, but a window would make that
  // code start a websocket.
  Object.assign(globalThis, { localStorage })
  // Forget what the last test left in memory and storage.
  reload(
    'web/lib/util/local',
    'web/hooks/use-persistent-local-state',
    'client-common/hooks/use-persistent-in-memory-state',
    'client-common/hooks/use-api-getter',
    'web/hooks/use-api-getter',
    'web/components/site-activity'
  )
  const { SiteActivity } = await import('./site-activity')
  class IntersectionObserver {
    observe() {}
    disconnect() {}
  }
  Object.assign(globalThis, { window, document, IntersectionObserver })
  const { createRoot } = await import('react-dom/client')

  requests = []
  const root = createRoot(document.getElementById('page'))
  t.after(() => settled(() => root.unmount()))
  await settled(() => root.render(<SiteActivity />))
  await requests.at(-1)?.answer()

  const box: HTMLInputElement = document.querySelector('input[type=number]')
  const setValue = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value'
  )?.set
  return {
    // The filter used to be applied 100 ms after a click.
    settle: () => settled(() => new Promise((r) => setTimeout(r, 150))),
    pick: (name: string) =>
      settled(() => {
        const buttons: HTMLElement[] = [...document.querySelectorAll('button')]
        buttons.find((button) => button.textContent === name)?.click()
      }),
    focusBox: () => settled(() => box.focus()),
    type: (text: string) =>
      settled(() => {
        setValue?.call(box, text)
        box.dispatchEvent(new window.Event('input', { bubbles: true }))
      }),
    leaveBox: () => settled(() => box.blur()),
    spinning: () => !!document.querySelector('[role=status]'),
  }
}

test('picking the same amount keeps the list', { skip }, async (t) => {
  const page = await openPage(t)
  assert.equal(page.spinning(), false)
  const sent = requests.length
  await page.pick('M$1000')
  await page.settle()
  assert.equal(page.spinning(), false)
  assert.equal(requests.length, sent)
})

test('leaving the box untouched does nothing', { skip }, async (t) => {
  const page = await openPage(t)
  const sent = requests.length
  await page.focusBox()
  await page.leaveBox()
  await page.settle()
  assert.equal(requests.length, sent)
  assert.equal(page.spinning(), false)
})

test('an amount loads, or can be taken back', { skip }, async (t) => {
  const page = await openPage(t)
  await page.focusBox()
  await page.type('50')
  await page.leaveBox()
  await page.settle()
  assert.equal(requests.at(-1)?.amount, 50)
  assert.equal(page.spinning(), true)

  await page.pick('M$1000')
  await page.settle()
  assert.equal(page.spinning(), false)

  await page.pick('M$500')
  await page.settle()
  assert.equal(requests.at(-1)?.amount, 500)
  assert.equal(page.spinning(), true)
  await requests.at(-1)?.answer()
  assert.equal(page.spinning(), false)
})
