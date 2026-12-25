// What useAPIGetter shows before its own answer arrives. From web/:
//   node -r ./test-register.cjs --test hooks/use-api-getter.test.ts
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import {
  mountComponent,
  openPage,
  reload,
  settled,
  unmountAll,
} from 'web/lib/native/test-page'

type Topics = { contractId: string }
type Hook = (
  path: string,
  props: Topics | undefined,
  apiCall: (path: string, props: Topics) => Promise<string>,
  ignoreDependencies?: string[],
  overrideKey?: string,
  enabled?: boolean
) => { data: string | undefined; error: unknown; refresh: () => Promise<void> }

let closePage: () => void
let useGetter: Hook
let answer: Record<string, (ok: boolean) => void>

beforeEach(async () => {
  closePage = openPage().close
  // Fresh copies, so no data is kept from the test before.
  reload(
    'client-common/hooks/use-persistent-in-memory-state',
    'client-common/hooks/use-api-getter'
  )
  const hooks = await import('client-common/hooks/use-api-getter')
  useGetter = hooks.useAPIGetterWithCall as unknown as Hook
  answer = {}
})

afterEach(async () => {
  await unmountAll()
  closePage()
})

// A request is answered when the test says so, with the name of its market.
const api = (_path: string, { contractId }: Topics) =>
  new Promise<string>((resolve, reject) => {
    answer[contractId] = (ok) =>
      ok ? resolve(`topics of ${contractId}`) : reject(new Error('failed'))
  })

const show = async (
  contractId: string | undefined,
  opts: { overrideKey?: string; enabled?: boolean } = {}
) => {
  const view = { contractId, seen: [] as (string | undefined)[] }
  const { rerender } = await mountComponent(() => {
    const { data } = useGetter(
      'topics',
      view.contractId ? { contractId: view.contractId } : undefined,
      api,
      undefined,
      opts.overrideKey,
      opts.enabled
    )
    view.seen.push(data)
    return null
  })
  const now = () => view.seen[view.seen.length - 1]
  return { view, rerender, now }
}

test("a new card does not show the last card's data while its own loads", async () => {
  const first = await show('a')
  await settled(() => answer.a(true))
  assert.equal(first.now(), 'topics of a')

  const second = await show('b')
  assert.equal(second.now(), undefined)
  await settled(() => answer.b(true))
  assert.equal(second.now(), 'topics of b')
  assert.ok(!second.view.seen.includes('topics of a'))
  assert.equal(first.now(), 'topics of a')
})

test('nor when it asks for nothing yet, or is switched off', async () => {
  await show('a')
  await settled(() => answer.a(true))
  assert.equal((await show(undefined)).now(), undefined)
  assert.equal((await show('b', { enabled: false })).now(), undefined)
})

test('the same request shows its data at once when mounted again', async () => {
  await show('a')
  await settled(() => answer.a(true))
  await unmountAll()
  const again = await show('a')
  assert.equal(again.view.seen[0], 'topics of a')
})

test('data already on screen stays while new props load', async () => {
  const { view, rerender, now } = await show('a')
  await settled(() => answer.a(true))
  view.contractId = 'b'
  await rerender()
  assert.equal(now(), 'topics of a')
  await settled(() => answer.b(true))
  assert.equal(now(), 'topics of b')

  // The same for data that was restored on mount rather than loaded.
  await unmountAll()
  const again = await show('b')
  again.view.contractId = 'c'
  await again.rerender()
  assert.equal(again.now(), 'topics of b')
  await settled(() => answer.c(false))
  assert.equal(again.now(), undefined)
})

test('callers that share data under a key of their own still do', async () => {
  await show('a', { overrideKey: 'shared' })
  await settled(() => answer.a(true))
  const second = await show('b', { overrideKey: 'shared' })
  assert.equal(second.now(), 'topics of a')
})
