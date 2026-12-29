// What the ticket keeps when you pick another answer. It needs the jsdom that
// the script tests use, and is skipped without it. Run from web/:
//   node -r ./test-register.cjs --test components/bet/three-way-ticket.test.tsx
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import * as React from 'react'
import type { CPMMMultiContract } from 'common/contract'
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

const answers = [
  ['Home', 0.5],
  ['Draw', 0.3],
  ['Away', 0.2],
].map(([text, prob], index) => ({
  id: text,
  text,
  index,
  prob,
  poolYes: 100 * Math.sqrt((1 - Number(prob)) / Number(prob)),
  poolNo: 100 * Math.sqrt(Number(prob) / (1 - Number(prob))),
}))
const contract = {
  id: 'c1',
  slug: 'home-away',
  creatorUsername: 'someone',
  question: 'Home vs Away',
  outcomeType: 'MULTIPLE_CHOICE',
  mechanism: 'cpmm-multi-1',
  shouldAnswersSumToOne: true,
  addAnswersMode: 'DISABLED',
  token: 'MANA',
  totalLiquidity: 10000,
  collectedFees: { creatorFee: 0, platformFee: 0, liquidityFee: 0 },
  answers,
} as unknown as CPMMMultiContract

const nothing = () => undefined
const Plain = (props: { children: React.ReactNode }) => <>{props.children}</>

test(
  'another answer keeps the amount, side and Quick or Limit',
  { skip },
  async (t) => {
    const me = { id: 'me', balance: 1000 }
    standIn({
      'web/hooks/use-user': {
        useUser: () => me,
        usePrivateUser: () => me,
        useIsAuthorized: () => true,
      },
      'web/components/native-message-provider': { useNativeInfo: () => ({}) },
      'web/hooks/use-portfolio-history': { useCurrentPortfolio: nothing },
      'web/lib/api/api': { api: async () => [], APIError: Error },
      'web/lib/service/analytics': { track: nothing, withTracking: nothing },
      'next/link': { __esModule: true, default: Plain },
      'web/components/layout/modal': { Modal: Plain, MODAL_CLASS: '' },
    })
    t.after(restoreModules)
    // Loaded before there is a window: some of it would start browser clients.
    const { ThreeWayTradeDialog } = await import('./bet-dialog')

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { window } = new (require(jsdomPath).JSDOM)('<main></main>', {
      url: 'http://localhost',
    })
    t.after(() => window.close())
    Object.assign(globalThis, {
      window,
      document: window.document,
      Element: window.Element,
      HTMLButtonElement: window.HTMLButtonElement,
      HTMLInputElement: window.HTMLInputElement,
      HTMLTextAreaElement: window.HTMLTextAreaElement,
      HTMLSelectElement: window.HTMLSelectElement,
      Node: window.Node,
      IntersectionObserver: class {
        observe = nothing
        unobserve = nothing
      },
    })
    const { createRoot } = await import('react-dom/client')
    const main: HTMLElement = window.document.querySelector('main')
    const root = createRoot(main)
    t.after(() => act(async () => root.unmount()))

    const press = (text: string) =>
      act(async () => {
        const all = Array.from(main.querySelectorAll<HTMLElement>('*'))
        const found = all.find((e) => e.textContent === text)
        assert.ok(found, `${text} is on screen`)
        found.click()
      })
    const field = (label: string) =>
      main.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
    const type = (label: string, value: string) =>
      act(async () => {
        const input = field(label)
        const { set } = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          'value'
        )!
        set!.call(input, value)
        input!.dispatchEvent(new window.Event('input', { bubbles: true }))
      })
    const entered = () => ({
      amount: field('Bet amount')?.value,
      side: ['YES', 'NO'].find((side) =>
        Array.from(main.querySelectorAll('button')).some((b) =>
          new RegExp(`^Buy .*\\b${side}\\b`).test(b.textContent ?? '')
        )
      ),
      limit: field('Limit probability (%)')?.value,
    })

    await act(async () => {
      root.render(
        <ThreeWayTradeDialog
          contract={contract}
          open
          setOpen={nothing}
          trackingLocation="test"
          initialAnswerId="Home"
        />
      )
    })
    assert.deepEqual(entered(), { amount: '50', side: 'YES', limit: undefined })

    await type('Bet amount', '200')
    await press('NO')
    await press('Draw30%')
    assert.deepEqual(entered(), { amount: '200', side: 'NO', limit: undefined })

    // The limit price belongs to the answer, so it starts at that one's chance.
    await press('Limit')
    assert.deepEqual(entered(), { amount: '200', side: 'NO', limit: '30' })
    await type('Bet amount', '300')
    await type('Limit probability (%)', '40')
    await press('Away20%')
    assert.deepEqual(entered(), { amount: '300', side: 'NO', limit: '20' })

    // A box left empty, as after a bet, starts at the usual amount again.
    await press('Quick')
    await type('Bet amount', '')
    await press('Home50%')
    assert.deepEqual(entered(), { amount: '50', side: 'NO', limit: undefined })
  }
)
