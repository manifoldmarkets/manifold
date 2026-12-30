// Selling from the list of positions on your profile. From web/:
//   node -r ./test-register.cjs --test components/bet/sold-position-row.test.tsx
// It needs a DOM: see the top of components/editor/editor-mount.test.ts for
// where that comes from. Without it these tests are skipped.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ServerMessage } from 'common/api/websockets'
import { restoreModules, settled, standIn } from 'web/lib/native/test-page'

type Props = Record<string, any>

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime (see editor-mount.test.ts)'

const market = (id: string, prob: number) => ({
  id,
  question: `Question ${id}?`,
  slug: id,
  creatorUsername: 'someone',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  token: 'MANA',
  closeTime: Date.now() + 1e9,
  pool: { YES: 100, NO: 100 },
  p: prob,
  prob,
  probChanges: { day: 0 },
})
const position = (contractId: string, YES: number, lastBetTime: number) => ({
  userId: 'me',
  contractId,
  answerId: null,
  lastBetTime,
  lastProb: 0.4,
  totalShares: { YES, NO: 0 },
  maxSharesOutcome: YES > 0 ? 'YES' : null,
  totalAmountInvested: 200,
  totalAmountSold: 0,
  invested: 200,
  payout: YES * 0.5,
  profit: YES * 0.5 - 200,
  profitPercent: 0,
})

const openProfile = async (username = 'me') => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { JSDOM } = require(jsdomPath)
  // Loads what the list imports before there is a page.
  await import('./user-bets-table')
  const { window } = new JSDOM('', { pretendToBeVisual: true })
  window.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  for (const name of [
    'document',
    'navigator',
    'Node',
    'Element',
    'HTMLElement',
    'IntersectionObserver',
    'self',
    'window',
  ])
    Object.defineProperty(globalThis, name, {
      value: name === 'window' ? window : window[name],
      configurable: true,
    })

  // What the page listens to, and the position in the opened row.
  const topics = new Map<string, (msg: ServerMessage<'broadcast'>) => void>()
  let summary: Props | undefined
  standIn({
    'client-common/hooks/use-api-subscription': {
      useApiSubscription: (opts: Props) => {
        if (opts.enabled === false) return
        for (const topic of opts.topics) topics.set(topic, opts.onBroadcast)
      },
    },
    'client-common/hooks/use-bets': { useContractBets: () => [] },
    'web/hooks/use-user': {
      useUser: () => ({ id: 'me' }),
      useIsAuthorized: () => true,
    },
    'web/hooks/use-persistent-query-state': {
      usePersistentQueryState: () => ['', () => {}],
    },
    'web/components/sweepstakes-provider': {
      useSweepstakes: () => ({ prefersPlay: true }),
    },
    'web/lib/api/api': {
      api: async () => ({
        contracts: [market('new', 0.5), market('old', 0.5)],
        metricsByContract: {
          new: [position('new', 1000, 2)],
          old: [position('old', 600, 1)],
        },
      }),
    },
    'web/components/bet/contract-bets-table': { ContractBetsTable: () => null },
    'web/components/bet/order-book': { OrderTable: () => null },
    'web/components/bet/user-bet-summary': {
      BetsSummary: (props: Props) => {
        summary = props
        return null
      },
    },
  })
  delete require.cache[require.resolve('./user-bets-table')]
  const { UserBetsTable } = await import('./user-bets-table')
  const { createRoot } = await import('react-dom/client')
  const body: HTMLElement = window.document.body
  const root = createRoot(body)
  await settled(() =>
    root.render(<UserBetsTable user={{ id: username } as any} />)
  )
  // Not the buttons above the columns.
  const rows = () =>
    ([...body.querySelectorAll('[role=button]')] as HTMLElement[]).filter(
      (button) => button.querySelector('a')
    )
  return {
    rows: () => rows().map((row) => row.textContent!.replace(/\s+/g, ' ')),
    open: (i: number) => settled(() => rows()[i].click()),
    summary: () => summary!,
    topics,
    send: (topic: string, data: Props) =>
      settled(() => topics.get(topic)?.({ type: 'broadcast', topic, data })),
    close: async () => {
      await settled(() => root.unmount())
      restoreModules()
    },
  }
}

test('the row and the summary follow a sale', { skip }, async () => {
  const page = await openProfile()
  assert.match(page.rows()[1], /Question old\?50%.*Ṁ300.*Ṁ600YES/)
  await page.open(1)

  await page.send('contract/old', {
    contract: { id: 'old', prob: 0.4, p: 0.4 },
  })
  await page.send('contract/old/user-metrics/me', {
    metrics: [position('old', 100, 3)],
  })
  assert.match(page.rows()[1], /Question old\?40%.*Ṁ40.*Ṁ100YES/)
  assert.equal(page.summary().metric.totalShares.YES, 100)
  assert.equal(page.summary().contract.prob, 0.4)
  // The other row is as it was.
  assert.match(page.rows()[0], /Question new\?50%.*Ṁ500.*Ṁ1,000YES/)
  await page.close()
})

test('a row you sold out of stays where it is, at 0', { skip }, async () => {
  const page = await openProfile()
  await page.open(1)
  await page.send('contract/old/user-metrics/me', {
    metrics: [position('old', 0, 3)],
  })
  assert.equal(page.rows().length, 2)
  assert.match(page.rows()[1], /Question old\?.*Ṁ0.*Ṁ0/)
  await page.close()
})

test("nothing is listened to on someone else's profile", { skip }, async () => {
  const page = await openProfile('someone')
  await page.open(1)
  assert.equal(page.topics.size, 0)
  await page.close()
})
