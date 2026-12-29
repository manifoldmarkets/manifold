import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { useLoadPastBlocked } from './blocked-topics'

// From web/:
//   node -r ./test-register.cjs --test components/sports/blocked-topics.test.tsx

type State = ReturnType<typeof useLoadPastBlocked>

/** A page of 20 games, all of them blocked, with more to load. */
function mountPage(loadMore: () => Promise<boolean>, refreshing = false) {
  // React DOM only needs event targets here: the page renders nothing.
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }),
    document: new EventTarget(),
  })
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: 'DIV',
    ownerDocument: document,
  })
  const root = createRoot(container as unknown as HTMLElement)
  const page = { states: [] as State[] } as {
    state: State
    /** Every state rendered, so a message that only flashes shows up. */
    states: State[]
    render: (loaded: number, busy?: boolean) => void
  }
  function Page(props: { loaded: number; busy: boolean }) {
    const { loaded, busy } = props
    page.state = useLoadPastBlocked({
      feed: 'soccer',
      shown: loaded > 20 ? 1 : 0,
      loaded,
      hasMore: true,
      loadMore,
      busy,
    })
    page.states.push(page.state)
    return null
  }
  page.render = (loaded, busy = false) =>
    flushSync(() => root.render(<Page loaded={loaded} busy={busy} />))
  page.render(20, refreshing)
  const unmount = () => {
    root.unmount()
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
  }
  return { page, unmount }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await setImmediate()
}

test('a failed load past blocked games offers a retry, which loads again', async (t) => {
  // loadMore answers false when the read failed.
  const answers = [false, false, true]
  let loads = 0
  const { page, unmount } = mountPage(async () => {
    const more = answers[loads++]
    await setImmediate()
    if (more) page.render(40)
    return more
  })
  t.after(unmount)
  assert.equal(page.state.looking, true)
  assert.equal(page.state.retry, undefined)

  await settle()
  assert.equal(loads, 1)
  assert.equal(page.state.looking, false)
  assert.ok(page.state.retry, 'no retry after a failed load')

  // It looks again, and offers another try when that fails too.
  flushSync(() => page.state.retry?.())
  assert.equal(page.state.looking, true)
  assert.equal(page.state.retry, undefined)
  await settle()
  assert.equal(loads, 2)
  assert.ok(page.state.retry)

  flushSync(() => page.state.retry?.())
  await settle()
  assert.equal(loads, 3)
  assert.deepEqual(page.state, { looking: false, retry: undefined })
})

test("a refresh of a cached page of blocked games isn't a failed load", async (t) => {
  // As useSportsSchedule's: it reads nothing while the feed is re-read.
  let refreshing = true
  let reads = 0
  const { page, unmount } = mountPage(async () => {
    if (refreshing) return true
    reads++
    await setImmediate()
    page.render(40)
    return true
  }, refreshing)
  t.after(unmount)
  await settle()
  assert.equal(page.state.looking, true)

  refreshing = false
  page.render(20)
  await settle()
  assert.equal(reads, 1)
  assert.deepEqual(page.state, { looking: false, retry: undefined })
  assert.ok(
    page.states.every((s) => !s.retry),
    'offered a retry'
  )
})
