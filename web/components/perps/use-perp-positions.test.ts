// Positions that fail to load are told apart from ones still loading. From web/:
//   node -r ./test-register.cjs --test components/perps/use-perp-positions.test.ts
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

// The installed Node types predate this.
const { timers } = mock as unknown as {
  timers: {
    enable: (options: { apis: string[] }) => void
    tick: (ms: number) => void
    reset: () => void
  }
}

let page: ReturnType<typeof openPage>
let online: boolean

const nextPoll = () => settled(() => timers.tick(15_000))

beforeEach(() => {
  timers.enable({ apis: ['setInterval'] })
  page = openPage({
    setUp: (window) =>
      Object.assign(window, {
        setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
        clearInterval: (id: NodeJS.Timeout) => clearInterval(id),
      }),
  })
  Object.assign(page.document, { hidden: false })
  standIn({
    'web/lib/api/api': {
      api: async () => {
        if (!online) throw new Error('offline')
        return []
      },
    },
  })
  reload('web/components/perps/use-perp-positions')
})

afterEach(async () => {
  await unmountAll()
  page.close()
  timers.reset()
  restoreModules()
})

test('a failed first load is reported until one works', async () => {
  const { usePerpPositions } = await import('./use-perp-positions')
  let state: ReturnType<typeof usePerpPositions> | undefined
  online = false
  await mountComponent(() => {
    state = usePerpPositions('market')
    return null
  })
  assert.equal(state?.positions, null)
  assert.equal(state?.failed, true)

  online = true
  await nextPoll()
  assert.deepEqual(state?.positions, [])
  assert.equal(state?.failed, false)

  // Later on the positions already shown stay.
  online = false
  await nextPoll()
  assert.deepEqual(state?.positions, [])
  assert.equal(state?.failed, false)
})
