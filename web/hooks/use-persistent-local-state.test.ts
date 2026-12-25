// The two hooks that keep state under a key: what they restore, and how often
// they read it. From web/:
//   node -r ./test-register.cjs --test hooks/use-persistent-local-state.test.ts
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type State = readonly [string[], (value: string[]) => void, ...unknown[]]
type Hook = (initialValue: string[], key: string) => State

const parsed: string[] = []
let closePage: () => void

const loadHooks = async (stored: Record<string, string>) => {
  closePage = openPage({ localStorage: stored }).close
  standIn({
    'common/util/json': {
      safeJsonParse: (json?: string | null) => {
        if (!json) return null
        parsed.push(json)
        return JSON.parse(json)
      },
    },
  })
  reload(
    'client-common/hooks/use-persistent-in-memory-state',
    'web/hooks/use-is-client',
    'web/hooks/use-persistent-local-state',
    'web/lib/util/local'
  )
  const inMemory = await import(
    'client-common/hooks/use-persistent-in-memory-state'
  )
  const local = await import('web/hooks/use-persistent-local-state')
  return {
    memory: inMemory.usePersistentInMemoryState as Hook,
    local: local.usePersistentLocalState as Hook,
  }
}

const show = async (hook: Hook, firstKey: string) => {
  const view = { key: firstKey, state: undefined as unknown as State }
  const { rerender } = await mountComponent(() => {
    view.state = hook(['default'], view.key)
    return null
  })
  return { view, rerender }
}

afterEach(async () => {
  await unmountAll()
  closePage()
  restoreModules()
  parsed.length = 0
})

for (const kind of ['memory', 'local'] as const)
  test(`${kind} state is restored, and not parsed again on each render`, async () => {
    const hook = (await loadHooks({}))[kind]
    const first = await show(hook, 'market-1')
    assert.deepEqual(first.view.state[0], ['default'])
    await settled(() => first.view.state[1](['saved']))
    await unmountAll()

    const { view, rerender } = await show(hook, 'market-1')
    assert.deepEqual(view.state[0], ['saved'])
    parsed.length = 0
    for (let i = 0; i < 5; i++) await rerender()
    assert.deepEqual(view.state[0], ['saved'])
    assert.deepEqual(parsed, [])

    // Another key, as when going from one market to another, and back.
    view.key = 'market-2'
    await rerender()
    assert.deepEqual(view.state[0], ['default'])
    view.key = 'market-1'
    await rerender()
    assert.deepEqual(view.state[0], ['saved'])
  })
