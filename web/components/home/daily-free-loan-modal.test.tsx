import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { User } from 'common/user'
import * as modal from 'web/components/layout/modal'
import * as apiGetter from 'web/hooks/use-api-getter'
import { DailyFreeLoanModal } from './daily-free-loan-modal'

afterEach(() => mock.restoreAll())

const show = (
  loans: { free: number; margin: number },
  totalOwed: number | undefined
) => {
  const read: string[] = []
  const answers: Record<string, unknown> = {
    'get-free-loan-available': {
      available: 0,
      canClaim: false,
      currentFreeLoan: loans.free,
      currentMarginLoan: loans.margin,
      totalLoan: loans.free + loans.margin,
      maxLoan: 9000,
      todaysFreeLoan: 12,
    },
    'get-total-loan-amount':
      totalOwed === undefined ? undefined : { totalOwed },
  }
  mock.method(apiGetter, 'useAPIGetter', ((path: string, props: unknown) => {
    if (props) read.push(path)
    return { data: props && answers[path] }
  }) as any)
  mock.method(modal, 'Modal', ((props: any) => props.children) as any)
  const text = renderToStaticMarkup(
    <DailyFreeLoanModal user={{ id: 'me' } as User} isOpen setOpen={() => {}} />
  )
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
  return { loan: text.match(/TOTAL LOAN (.*? Max: \S+)/)?.[1], read }
}

test('the total and the margin loan include the interest that is owed', () => {
  assert.equal(
    show({ free: 100, margin: 2000 }, 2186.4).loan,
    'Ṁ2,286 Free: Ṁ100 • Margin: Ṁ2,186 incl. interest • Max: Ṁ9,000'
  )
})

test('without interest, or before it has loaded, only the loan is shown', () => {
  const loanOnly = 'Ṁ2,100 Free: Ṁ100 • Margin: Ṁ2,000 • Max: Ṁ9,000'
  assert.equal(show({ free: 100, margin: 2000 }, 2000).loan, loanOnly)
  assert.equal(show({ free: 100, margin: 2000 }, undefined).loan, loanOnly)
})

test('without a margin loan, what is owed is not asked for', () => {
  const { loan, read } = show({ free: 100, margin: 0 }, 0)
  assert.equal(loan, 'Ṁ100 Free: Ṁ100 • Margin: Ṁ0 • Max: Ṁ9,000')
  assert.deepEqual(read, ['get-free-loan-available'])
})
