// Which list the Following / Followers window on a profile opens on. It needs
// the jsdom that the script tests use, and is skipped without it. Run from web/:
//   node -r ./test-register.cjs --test components/profile/follows-window.test.tsx
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import * as React from 'react'
import type { User } from 'common/user'
import { restoreModules, standIn } from 'web/lib/native/test-page'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime'

// React 19 keeps act on 'react'; the installed type package predates that.
const { act } = React as unknown as {
  act: (run: () => Promise<void>) => Promise<void>
}

// Stand-ins that need nothing a real screen has.
const Plain = (props: { children: React.ReactNode }) => props.children
const PlainModal = (props: {
  open: boolean
  setOpen: (open: boolean) => void
  children: React.ReactNode
}) =>
  props.open ? (
    <>
      {props.children}
      <button onClick={() => props.setOpen(false)}>Close</button>
    </>
  ) : null

test('each button opens its own list', { skip }, async (t) => {
  standIn({
    'web/hooks/use-follows': {
      useFollows: () => ['a'],
      useFollowers: () => ['b', 'c'],
    },
    'web/hooks/use-leagues': { useLeagueInfo: () => undefined },
    'web/components/follow-list': { FollowList: () => null },
    'next/link': { __esModule: true, default: () => null },
    'web/components/layout/modal': { Modal: PlainModal },
    'web/components/widgets/carousel': { Carousel: Plain },
    'web/components/widgets/tooltip': { Tooltip: Plain },
  })
  t.after(restoreModules)
  // Loaded before there is a window: some of it would start browser clients.
  const { ProfilePublicStats } = await import('web/pages/[username]/index')

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { window } = new (require(jsdomPath).JSDOM)('<main></main>')
  t.after(() => window.close())
  Object.assign(globalThis, { window, document: window.document })
  const { createRoot } = await import('react-dom/client')
  const main: HTMLElement = window.document.querySelector('main')
  const root = createRoot(main)
  t.after(() => act(async () => root.unmount()))

  const show = (id: string) =>
    act(async () => {
      const user = { id, username: id, name: id } as User
      root.render(<ProfilePublicStats user={user} currentUser={null} />)
    })
  const press = (text: string) =>
    act(async () => {
      const all = Array.from(main.querySelectorAll<HTMLElement>('*'))
      const found = all.find(
        (e) => e.textContent === text && e.matches('button, [tabindex]')
      )
      assert.ok(found, `${text} is on screen`)
      found.click()
    })
  const list = () =>
    main.querySelector('[role=tab][aria-selected=true]')?.textContent

  await show('ada')
  await press('2 Followers')
  assert.equal(list(), 'Followers')
  await press('Following')
  assert.equal(list(), 'Following')
  await press('Close')
  assert.equal(list(), undefined)

  await press('2 Followers')
  assert.equal(list(), 'Followers')
  await press('Close')
  await press('1 Following')
  assert.equal(list(), 'Following')
  await press('Close')

  await show('ben')
  await press('2 Followers')
  assert.equal(list(), 'Followers')
})
