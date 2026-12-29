// The loan chest on home and the window it opens. From web/:
//   node -r ./test-register.cjs --test components/home/daily-loan.test.tsx
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import * as React from 'react'
import type { User } from 'common/user'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type Props = Record<string, any>

let closePage: () => void = () => undefined
afterEach(async () => {
  await unmountAll()
  restoreModules()
  closePage()
})

const text = (node: React.ReactNode): string =>
  React.Children.toArray(node)
    .map((child) =>
      React.isValidElement(child)
        ? text((child as React.ReactElement<Props>).props.children)
        : String(child)
    )
    .join(' ')
    .replace(/\s+/g, ' ')

test('opened, paid back elsewhere, opened again: shows what is owed now', async () => {
  // What the server knows.
  const loan = { free: 100, margin: 2000, owed: 2186.4, canClaim: true }
  let failOwed = false
  let answerFirst = () => {}
  const first = new Promise<void>((resolve) => (answerFirst = resolve))
  const api = async (path: string) => {
    if (path === 'claim-free-loan') {
      loan.canClaim = false
      return { success: true, amount: 12 }
    }
    if (path === 'get-total-loan-amount') {
      if (failOwed) throw new Error('failed')
      return { totalOwed: loan.owed }
    }
    if (path === 'get-next-loan-amount') return { available: 0 }
    await first
    return {
      available: loan.canClaim ? 12 : 0,
      canClaim: loan.canClaim,
      currentFreeLoan: loan.free,
      currentMarginLoan: loan.margin,
      totalLoan: loan.free + loan.margin,
      maxLoan: 9000,
      todaysFreeLoan: 12,
    }
  }

  // Runs the real chest and window, but keeps what they return instead of
  // drawing it.
  let chest: React.ReactElement<Props>
  let loanWindow: Props | undefined
  standIn({
    'web/components/widgets/tooltip': {
      Tooltip: (props: Props) => {
        chest = props.children
        return null
      },
    },
    'web/components/layout/modal': {
      Modal: (props: Props) => {
        loanWindow = props
        return null
      },
    },
    'web/components/profile/loans-modal': { LoansModal: () => null },
    'web/components/modals/verification-required-modal': {
      VerificationRequiredModal: () => null,
    },
    'web/hooks/use-is-mobile': { useIsMobile: () => false },
    'web/lib/api/api': { api },
  })
  reload('web/hooks/use-api-getter', 'web/components/home/daily-loan')
  const { DailyLoan } = await import('./daily-loan')
  closePage = openPage().close

  const user = { id: 'me', createdTime: 0 } as User
  await mountComponent(() => <DailyLoan user={user} />)
  const click = () => settled(() => chest.props.onClick())
  const close = () => settled(() => loanWindow?.setOpen(false))
  const shown = () => text(loanWindow?.children).match(/TOTAL LOAN (.*?) • Max/)

  // Opened before the day's loan has loaded, so there is one to claim after.
  await click()
  await settled(answerFirst)
  assert.equal(
    shown()?.[1],
    'Ṁ2,286 Free: Ṁ100 • Margin: Ṁ2,186 incl. interest'
  )
  await close()

  // Half is paid back on a market page. The next click claims, the one after
  // that opens the window.
  Object.assign(loan, { margin: 1000, owed: 1093.2 })
  await click()
  await click()
  assert.equal(
    shown()?.[1],
    'Ṁ1,193 Free: Ṁ100 • Margin: Ṁ1,093 incl. interest'
  )
  await close()

  // If what is owed can't be read, the old amount doesn't come back.
  failOwed = true
  await click()
  assert.equal(shown()?.[1], 'Ṁ1,100 Free: Ṁ100 • Margin: Ṁ1,000')
})
