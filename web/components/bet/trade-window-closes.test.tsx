// When a trade closes the window it was made in. From web/:
//   node -r ./test-register.cjs --test components/bet/trade-window-closes.test.tsx
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import * as React from 'react'
import type { MarketContract } from 'common/contract'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

// Node's own types here predate mock.timers.
const { timers } = mock as any

type Props = Record<string, any>
type Element = React.ReactElement<Props>

const market = {
  id: 'c1',
  creatorId: 'someone',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  token: 'MANA',
  pool: { YES: 1000, NO: 1000 },
  p: 0.5,
  prob: 0.5,
  totalLiquidity: 1000,
} as unknown as MarketContract

let page: ReturnType<typeof openPage>
let Panel: React.FunctionComponent<any>
// What the panel has on screen, and the answers its bets wait for.
let shown: React.ReactNode
let answers: (() => void)[]
let closed: number

beforeEach(async () => {
  // Loads what the panel imports before there is a page: some of it would ask
  // more of the page than this one has.
  await import('./bet-panel')
  answers = []
  closed = 0
  standIn({
    // Runs the real panel, but keeps what it shows instead of drawing it.
    'web/components/bet/trade-panel-layout': {
      TradePanelLayout: (props: Props) => {
        shown = props.children
        return null
      },
    },
    'client-common/hooks/use-bets': {
      useContractBets: () => [],
      useUnfilledBetsAndBalanceByUserId: () => ({
        unfilledBets: [],
        balanceByUserId: {},
      }),
    },
    'web/hooks/use-user': {
      useUser: () => ({ id: 'me', balance: 1000 }),
      usePrivateUser: () => undefined,
    },
    'web/hooks/use-store-review-nudge': { useStoreReviewNudge: () => () => {} },
    'web/lib/service/analytics': { track: () => {}, withTracking: () => {} },
    'web/lib/api/api': {
      APIError: class extends Error {},
      api: (_path: string, { amount }: { amount: number }) =>
        new Promise((resolve) => {
          const bet = { betId: 'b1', amount, shares: 2 * amount }
          answers.push(() => resolve({ ...bet, isFilled: true }))
        }),
    },
  })
  reload('web/components/bet/bet-panel')
  Panel = (await import('./bet-panel')).BuyPanelBody
  page = openPage()
  timers.enable({ apis: ['setTimeout'] })
})

afterEach(async () => {
  await unmountAll()
  timers.reset()
  page.close()
  restoreModules()
})

const openWindow = () =>
  mountComponent(() => (
    <Panel
      contract={market}
      outcome="YES"
      setOutcome={() => {}}
      onBuySuccess={() => closed++}
    />
  ))

// The props of the first element on screen for which `is` holds.
const find = (is: (props: Props) => unknown): Props => {
  const search = (node: React.ReactNode): Props | undefined => {
    for (const { props } of React.Children.toArray(node) as Element[]) {
      const found = props && (is(props) ? props : search(props.children))
      if (found) return found
    }
  }
  return search(shown) ?? assert.fail('not on screen')
}
const buy = () => settled(() => void find((p) => p.onSubmit).onSubmit())
const answer = () => settled(() => answers.shift()!())
const goTo = (type: 'Quick' | 'Limit') =>
  settled(() => {
    const { choicesMap, setChoice } = find((p) => p.choicesMap?.Limit)
    setChoice(choicesMap[type])
  })
const wait = (ms: number) => settled(() => timers.tick(ms))

test('a trade closes its window after a few seconds', async () => {
  await openWindow()
  await buy()
  await answer()
  await wait(2900)
  assert.equal(closed, 0)
  await wait(200)
  assert.equal(closed, 1)
})

test('it stays open if you go on to a limit order', async () => {
  await openWindow()
  await buy()
  await answer()
  await wait(1000)
  await goTo('Limit')
  await wait(10_000)
  assert.equal(closed, 0)
})

test('also if you go there before the trade is answered', async () => {
  await openWindow()
  await buy()
  await goTo('Limit')
  await answer()
  await wait(10_000)
  assert.equal(closed, 0)
})

test('a trade from a window you closed does not close the next one', async () => {
  await openWindow()
  await buy()
  await unmountAll()
  await openWindow()
  await answer()
  await wait(10_000)
  assert.equal(closed, 0)

  await buy()
  await answer()
  await wait(3100)
  assert.equal(closed, 1)
})
