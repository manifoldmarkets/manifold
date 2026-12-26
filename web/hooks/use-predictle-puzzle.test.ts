// A puzzle from an earlier day is replaced by today's. From web/:
//   node -r ./test-register.cjs --test hooks/use-predictle-puzzle.test.ts
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

const page = openPage()
after(async () => {
  await unmountAll()
  restoreModules()
  page.close()
})

test("just after midnight, the browser's cached puzzle is not kept", async () => {
  standIn({
    'web/lib/api/api': {
      // Only a request that skips the browser's cache reaches the server.
      api: async (_path: string, _props: unknown, options?: RequestInit) => ({
        dateString:
          options?.cache === 'no-store' ? getTodayDateStringPT() : '2026-01-01',
      }),
    },
  })
  reload('web/hooks/use-api-getter', 'web/hooks/use-predictle-puzzle')
  const { getTodayDateStringPT, usePredictlePuzzle } = await import(
    './use-predictle-puzzle'
  )

  let shown: string | undefined
  await mountComponent(() => {
    shown = usePredictlePuzzle().puzzle?.dateString
    return null
  })
  assert.equal(shown, getTodayDateStringPT())
})
