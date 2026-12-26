// The referrals and dashboards pages say so when their list can't be loaded,
// instead of showing a spinner forever. From web/:
//   node -r ./test-register.cjs --test components/dashboard/load-failed.test.tsx
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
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

type Element = React.ReactElement<Record<string, any>>

let closePage: () => void = () => undefined
let shown: React.ReactNode
let answers: { ok: (list: unknown[]) => void; fail: () => void }[]

// Runs the real page component, but keeps what it returns instead of drawing it.
const capture = (props: { children?: React.ReactNode }) => {
  shown = props.children
  return null
}
const Spinner = () => null
const List = () => null

const elements = (node: React.ReactNode): Element[] =>
  React.Children.toArray(node).flatMap((child) =>
    React.isValidElement(child)
      ? [child as Element, ...elements((child as Element).props.children)]
      : []
  )
const has = (type: unknown) => elements(shown).some((e) => e.type === type)
const message = () => elements(shown).find((e) => e.props.role === 'alert')
const tryAgain = () => {
  const button = elements(message()).find((e) => e.props.onClick)
  assert.ok(button, 'there is a "Try again" button')
  return settled(() => button.props.onClick())
}

// A request is answered when the test says so.
const request = () =>
  new Promise((resolve, reject) => {
    answers.push({ ok: resolve, fail: () => reject(new Error('failed')) })
  })
const waitUntil = async (ready: () => boolean, problem: string) => {
  for (let i = 0; !ready(); i++) {
    assert.ok(i < 60, problem)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
// The dashboards page waits a moment before it sends its request.
const waitForRequest = (count: number) =>
  waitUntil(() => answers.length >= count, `request ${count} was not sent`)

beforeEach(() => {
  answers = []
  shown = undefined
  mock.method(console, 'error', () => undefined)
})

afterEach(async () => {
  await unmountAll()
  restoreModules()
  mock.restoreAll()
  closePage()
})

test('referrals: a failed list gets a message and can be tried again', async () => {
  standIn({
    'web/components/layout/page': { Page: capture },
    'web/components/widgets/loading-indicator': { LoadingIndicator: Spinner },
    'web/lib/firebase/server-auth': { redirectIfLoggedOut: () => undefined },
    'web/lib/supabase/referrals': { getReferrals: request },
    'web/hooks/use-user': { useUser: () => ({ id: 'me', username: 'me' }) },
    'web/hooks/use-api-getter': { useAPIGetter: () => ({ data: undefined }) },
  })
  reload('web/pages/referrals')
  const { default: ReferralsPage } = await import('web/pages/referrals')
  // The editor's modules only load without a page, so it is opened after them.
  closePage = openPage().close
  await mountComponent(ReferralsPage)
  assert.ok(has(Spinner))

  await settled(() => answers[0].fail())
  assert.ok(message())
  assert.ok(!has(Spinner))

  await tryAgain()
  assert.ok(has(Spinner))
  assert.ok(!message())

  await settled(() => answers[1].ok([{ id: 'a', username: 'a', name: 'A' }]))
  assert.ok(!has(Spinner))
  assert.ok(!message())
  assert.equal(answers.length, 2)
})

// Opens the dashboards page. `state` is what the browser keeps for its place in
// the history: a new one when it's opened by a link, the old one after Back.
type Place = { state: unknown }
let search: string
const loadDashboards = async () => {
  standIn({
    'web/components/layout/col': { Col: capture },
    'web/components/dashboard/dashboard-cards': { DashboardCards: List },
    'web/lib/api/api': { supabaseSearchDashboards: request },
    'web/hooks/use-dashboard': {
      useYourDashboards: () => [],
      useYourFollowedDashboards: () => [],
    },
    'web/hooks/use-persistent-query-state': {
      usePersistentQueryState: () => [search, () => undefined],
    },
  })
  // Fresh copies, so no list is kept from the test before.
  reload(
    'client-common/hooks/use-persistent-in-memory-state',
    'web/hooks/use-has-loaded',
    'web/hooks/use-persistent-state',
    'web/components/dashboard/dashboard-search'
  )
  const { DashboardSearch } = await import('./dashboard-search')
  const page = openPage()
  closePage = page.close
  search = ''
  return async (place: Place) => {
    await unmountAll()
    Object.assign(page.window, {
      scrollTo: () => undefined,
      history: Object.assign(place, {
        replaceState: (state: unknown) => (place.state = state),
      }),
    })
    return mountComponent(DashboardSearch)
  }
}
const list = () => elements(shown).find((e) => e.type === List)?.props
const loaded = () => list()?.dashboards?.map((d: { id: string }) => d.id)

test('dashboards: a failed list gets a message and can be tried again', async () => {
  const open = await loadDashboards()
  await open({ state: null })
  await waitForRequest(1)
  // Without dashboards the list is a spinner.
  assert.ok(list() && !loaded())

  await settled(() => answers[0].fail())
  assert.ok(message())
  assert.ok(!list())

  await tryAgain()
  await waitForRequest(2)
  await settled(() => answers[1].ok([{ id: 'a' }]))
  assert.ok(!message())
  assert.deepEqual(loaded(), ['a'])
})

test('dashboards: going back after a failed load asks for the list again', async () => {
  const open = await loadDashboards()
  const place = { state: null }
  await open(place)
  await waitForRequest(1)
  await settled(() => answers[0].fail())

  await open(place)
  await waitForRequest(2)
  await settled(() => answers[1].ok([{ id: 'a' }]))
  assert.deepEqual(loaded(), ['a'])

  // Now that there is a list, going back shows it without a request.
  await open(place)
  await new Promise((resolve) => setTimeout(resolve, 600))
  assert.deepEqual(loaded(), ['a'])
  assert.equal(answers.length, 2)
})

test('dashboards: a list from before stays when loading it again fails', async () => {
  const open = await loadDashboards()
  await open({ state: null })
  await waitForRequest(1)
  await settled(() => answers[0].ok([{ id: 'a' }]))

  await open({ state: null })
  await waitForRequest(2)
  await settled(() => answers[1].fail())
  assert.deepEqual(loaded(), ['a'])
  assert.ok(!message())
})

test('dashboards: a list is not shown as the answer to another search', async () => {
  const open = await loadDashboards()
  const place = { state: null }
  const { rerender } = await open(place)
  await waitForRequest(1)
  await settled(() => answers[0].ok([{ id: 'a' }]))

  search = 'space'
  await rerender()
  await waitForRequest(2)
  await settled(() => answers[1].fail())
  assert.ok(message())
  assert.ok(!list())
  await tryAgain()
  await waitForRequest(3)
  // The list from before shows meanwhile. Its end is in view, so it asks for
  // more, which must not cancel the request for this search.
  await waitUntil(() => !!list(), 'the list from before is not shown')
  assert.deepEqual(loaded(), ['a'])
  await settled(() => void list()?.loadMore())
  await new Promise((resolve) => setTimeout(resolve, 300))
  await settled(() => answers[2].ok([{ id: 'space' }]))
  assert.deepEqual(loaded(), ['space'])

  // Back to the page as it was without a search.
  search = ''
  await open(place)
  await waitForRequest(4)
  await settled(() => answers[3].ok([{ id: 'a' }]))
  assert.deepEqual(loaded(), ['a'])
})
