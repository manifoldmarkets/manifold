import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { Children, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { toast } from 'react-hot-toast'
import type { User } from 'common/user'
import * as repayment from 'web/components/bet/pay-back-loan-form'
import * as modal from 'web/components/layout/modal'
import * as amountInput from 'web/components/widgets/amount-input'
import * as apiGetter from 'web/hooks/use-api-getter'
import * as eligibility from 'web/hooks/use-is-eligible-for-loans'
import * as webApi from 'web/lib/api/api'
import * as analytics from 'web/lib/service/analytics'
import { LoansModal } from './loans-modal'

const loans = {
  maxGeneralLoan: 9000,
  currentLoan: 2100,
  available: 6900,
  dailyLimit: 900,
  todayLoans: 0,
  availableToday: 900,
  currentFreeLoan: 100,
  currentMarginLoan: 2000,
  hasMarginLoanAccess: true,
  equity: 3000,
  portfolioValue: 5100,
}

afterEach(() => mock.restoreAll())

const settled = () => new Promise((resolve) => setImmediate(resolve))

const findButton = (node: ReactNode, key: string): any => {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<any>(child)) continue
    if (child.type === 'button' && String(child.key).endsWith(`$${key}`))
      return child.props
    const found = findButton(child.props.children, key)
    if (found) return found
  }
}

const show = (
  loanData: typeof loans | undefined,
  totalOwed: number | undefined
) => {
  const answers: Record<string, unknown> = {
    'get-next-loan-amount': loanData,
    'get-total-loan-amount':
      totalOwed === undefined ? undefined : { totalOwed },
  }
  let mostToRepay: number | undefined
  let mostToBorrow: number | undefined
  let onRepaid = () => {}
  let borrow100 = () => {}
  const requests: string[] = []
  mock.method(apiGetter, 'useAPIGetter', ((path: string) => {
    const refresh = async () => {
      requests.push(`${path} sent`)
      await settled()
      requests.push(`${path} answered`)
    }
    return { data: answers[path], refresh, refreshFresh: refresh }
  }) as any)
  mock.method(eligibility, 'useIsEligibleForLoans', (() => ({
    latestPortfolio: { loanTotal: 2100, balance: 0, investmentValue: 0 },
  })) as any)
  mock.method(modal, 'Modal', ((props: any) => {
    borrow100 = findButton(props.children, '100')?.onClick
    return props.children
  }) as any)
  mock.method(repayment, 'PayBackLoanForm', ((props: any) => {
    mostToRepay = props.totalLoan
    onRepaid = props.onSuccess
    return null
  }) as any)
  mock.method(amountInput, 'BuyAmountInput', ((props: any) => {
    mostToBorrow = props.maximumAmount
    return null
  }) as any)
  const html = renderToStaticMarkup(
    <LoansModal user={{ id: 'trader' } as User} isOpen setOpen={() => {}} />
  )
  const text = html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
  return {
    outstanding: text.match(
      /Total outstanding loan (.*?) (?:One-click|How it works)/
    )?.[1],
    equity: text.match(/Equity = .*?\) - .*?\)/)?.[0],
    available: text.match(/Available to borrow (.*?) Total out/)?.[1],
    mostToRepay,
    mostToBorrow,
    onRepaid,
    borrow100,
    requests,
  }
}

test('the total and the margin loan include the interest that is owed', () => {
  assert.equal(
    show(loans, 2186.4).outstanding,
    'Ṁ2,286 Free: Ṁ100 • Margin: Ṁ2,186 Incl. ~Ṁ186 accrued interest'
  )
})

test('without interest, or before it has loaded, only the loan is shown', () => {
  const loanOnly = 'Ṁ2,100 Free: Ṁ100 • Margin: Ṁ2,000'
  assert.equal(show(loans, 2000).outstanding, loanOnly)
  assert.equal(show(loans, undefined).outstanding, loanOnly)
  // Just borrowed more, and the interest is still from before.
  assert.equal(show(loans, 1500).outstanding, loanOnly)
  // The interest came first: it can't be told from the loan yet.
  assert.equal(show(undefined, 2186.4).outstanding, 'Ṁ0 Free: Ṁ0 • Margin: Ṁ0')
})

test('limits, equity and the most to repay do not depend on interest', () => {
  const withInterest = show(loans, 2186.4)
  const without = show(loans, 2000)
  assert.equal(withInterest.available, without.available)
  assert.equal(without.mostToBorrow, 900)
  assert.equal(without.mostToRepay, 2100)
  assert.equal(withInterest.mostToBorrow, 900)
  assert.equal(withInterest.mostToRepay, 2100)
  // 5,100 - 2,100 is the equity of 3,000 that the limits are based on.
  assert.equal(
    withInterest.equity,
    'Equity = Portfolio value (Ṁ5,100) - Outstanding loans before interest (Ṁ2,100)'
  )
  assert.match(without.equity ?? '', /- Outstanding loans \(Ṁ2,100\)/)
})

// The box takes the larger of the loan and what is owed on it. Read in the
// wrong order, a loan just taken or paid back would show as interest.
const LOAN = 'get-next-loan-amount'
const OWED = 'get-total-loan-amount'

test('after borrowing, the loan is read before what is owed', async () => {
  const { borrow100, requests } = show(loans, 2186.4)
  mock.method(webApi, 'api', (async () => ({ amount: 100 })) as any)
  mock.method(toast, 'success', (() => '') as any)
  mock.method(analytics, 'track', (() => {}) as any)
  borrow100()
  for (let i = 0; i < 5; i++) await settled()
  assert.deepEqual(requests, [
    `${LOAN} sent`,
    `${LOAN} answered`,
    `${OWED} sent`,
    `${OWED} answered`,
  ])
})

test('after paying back, what is owed is read before the loan', async () => {
  const { onRepaid, requests } = show(loans, 2186.4)
  onRepaid()
  for (let i = 0; i < 5; i++) await settled()
  assert.deepEqual(requests, [
    `${OWED} sent`,
    `${OWED} answered`,
    `${LOAN} sent`,
    `${LOAN} answered`,
  ])
})
