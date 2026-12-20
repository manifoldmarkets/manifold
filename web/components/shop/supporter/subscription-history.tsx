import { ClockIcon } from '@heroicons/react/outline'
import { useEffect, useRef, useState } from 'react'
import type { APIResponse } from 'common/api/schema'
import { SUPPORTER_TIERS } from 'common/supporter-config'
import { formatMoney } from 'common/util/format'
import { Button } from 'web/components/buttons/button'
import { api } from 'web/lib/api/api'
import { MembershipDetails } from './membership-details'
import { TierBadge } from './tier-badge'

type Payments = APIResponse<'get-membership-history'>
const paymentDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})

export function SubscriptionHistory({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false)
  return (
    <MembershipDetails
      title="Subscription history"
      icon={<ClockIcon className="text-ink-500 h-5 w-5" />}
      onToggle={setOpen}
    >
      {open && <PaymentHistory userId={userId} />}
    </MembershipDetails>
  )
}

// Fetch only while expanded. Keep private payment records out of shared caches.
function PaymentHistory({ userId }: { userId: string }) {
  const [attempt, setAttempt] = useState(0)
  const [payments, setPayments] = useState<Payments | 'error'>()
  useEffect(() => {
    let disposed = false
    api('get-membership-history', { userId }, { cache: 'no-store' }).then(
      (result) => {
        if (!disposed) setPayments(result)
      },
      () => {
        if (!disposed) setPayments('error')
      }
    )
    return () => {
      disposed = true
    }
  }, [userId, attempt])

  if (payments === 'error')
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="alert">Couldn't load subscription history.</span>
        <Button
          size="sm"
          color="gray-outline"
          onClick={() => {
            setPayments(undefined)
            setAttempt((n) => n + 1)
          }}
        >
          Try again
        </Button>
      </div>
    )
  if (!payments) return <p role="status">Loading payments…</p>
  return <PaymentList payments={payments} />
}

const paymentLabels = {
  start: 'Purchased',
  renewal: 'Renewed',
  change: 'Changed plan',
}

const PAGE_SIZE = 5

export function PaymentList({ payments }: { payments: Payments }) {
  const [limit, setLimit] = useState(PAGE_SIZE)
  const firstNewPayment = useRef<HTMLLIElement>(null)
  useEffect(() => {
    if (limit > PAGE_SIZE) firstNewPayment.current?.focus()
  }, [limit])
  if (!payments.length) return <p>No subscription payments yet.</p>
  return (
    <>
      <p className="text-ink-600 text-xs">
        Dates use Pacific time. Free days and plan changes can affect your
        actual end date.
      </p>
      <ol className="divide-ink-100 divide-y">
        {payments.slice(0, limit).map((p, index) => (
          <li
            key={p.id}
            tabIndex={-1}
            ref={index === limit - PAGE_SIZE ? firstNewPayment : undefined}
            className="space-y-1 py-3 first:pt-0 last:pb-0"
          >
            <div className="flex flex-wrap items-center justify-between gap-x-2 font-semibold">
              <span className="flex items-center gap-1.5">
                <TierBadge tier={p.tier} size="sm" />
                {SUPPORTER_TIERS[p.tier].name}
              </span>
              <span className="tabular-nums">
                {p.rail === 'mana'
                  ? p.amountMana !== null && Number.isFinite(p.amountMana)
                    ? `${formatMoney(p.amountMana)} · Mana`
                    : 'Mana'
                  : 'Stripe'}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-2">
              <span>
                {paymentLabels[p.kind]} {paymentDate.format(p.purchasedTime)}
              </span>
              {p.status !== 'paid' && (
                <span className="font-medium capitalize">{p.status}</span>
              )}
            </div>
            <div className="text-ink-600 text-xs">
              {p.status === 'paid' ? 'Paid period' : 'Original period'} ·{' '}
              {paymentDate.format(p.periodStart)} –{' '}
              {paymentDate.format(p.periodEnd)}
            </div>
          </li>
        ))}
      </ol>
      {limit < payments.length && (
        <Button
          size="sm"
          color="gray-outline"
          onClick={() => setLimit((n) => n + PAGE_SIZE)}
        >
          Show older payments
        </Button>
      )}
    </>
  )
}
