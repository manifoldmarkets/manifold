import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Children, isValidElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { APIError } from 'common/api/utils'
import { getChangedPrice } from '../use-purchase-quote'
import { DAY_MS, HOUR_MS } from 'common/util/time'
import { formatMoney } from 'common/util/format'
import { MembershipGrantView } from 'common/membership-grants'
import { PurchaseConfirmation } from './purchase-confirmation'
import { membershipStatus } from './membership-status'
import { OverdueRenewal, SubscribeButton } from './subscribe-button'
import { BenefitsTable } from './benefits-table'
import { MembershipGrantsPanel } from './membership-grants'

const props = {
  tier: 'plus',
  currentTier: 'premium',
  currentEntitlement: {
    userId: 'member',
    enabled: true,
    autoRenew: true,
    entitlementId: 'supporter-premium',
    grantedTime: Date.now() - 22 * DAY_MS,
    expiresTime: Date.now() + 8 * DAY_MS,
  },
  loading: false,
  onConfirm: () => undefined,
  onCancel: () => undefined,
} as const

function findConfirm(node: ReactNode): (() => void) | undefined {
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node))
    return
  if (node.props.children === 'Downgrade') return node.props.onClick
  return Children.toArray(node.props.children).map(findConfirm).find(Boolean)
}

test('a Pro upgrade is current in benefits while billing stays on Plus or free', () => {
  const paid = { ...props.currentEntitlement, entitlementId: 'supporter-basic' }
  const free = {
    ...paid,
    entitlementId: 'supporter-plus',
    autoRenew: false,
    metadata: { membershipGrantId: '9' },
  }
  for (const rows of [[free], [paid, free], [free, paid]]) {
    const { benefitTier, checkout } = membershipStatus(rows)
    assert.equal(benefitTier, 'plus')
    assert.equal(checkout.currentTier, rows.length === 1 ? null : 'basic')
    const html = renderToStaticMarkup(
      <BenefitsTable currentTier={benefitTier} activeTier="basic" />
    )
    const headers = html.split('</tr>')[0].split('</th>')
    assert.match(headers[3], /CURRENT/)
    assert.doesNotMatch(headers.slice(0, 3).join(''), /CURRENT/)
  }
})

test('the purchase control offers Plus again after grace even with a running upgrade', () => {
  const now = Date.now()
  const button = (hours: number) => {
    const paid = {
      ...props.currentEntitlement,
      entitlementId: 'supporter-basic',
      expiresTime: now - hours * HOUR_MS,
    }
    const free = {
      ...props.currentEntitlement,
      entitlementId: 'supporter-plus',
      autoRenew: false,
      metadata: { membershipGrantId: '9' },
    }
    const entitlements = [paid, free]
    const { checkout, overdueTier } = membershipStatus(
      entitlements,
      undefined,
      now
    )
    return renderToStaticMarkup(
      <>
        {overdueTier && (
          <OverdueRenewal
            tier={overdueTier}
            disabled={false}
            onCancel={() => undefined}
          />
        )}
        <SubscribeButton
          {...checkout}
          entitlements={entitlements}
          tier="basic"
          isAutoRenewing={checkout.currentEntitlement?.autoRenew}
          effectiveBalance={10000}
          loading={false}
          disabled={false}
          onClick={() => undefined}
        />
      </>
    )
  }
  assert.match(button(24), /Cancel Subscription/)
  assert.match(button(25), /Renew Plus/)
  const overdue = button(26)
  assert.match(overdue, /Plus renewal is overdue/)
  assert.match(overdue, />Cancel</)
  assert.match(overdue, /Renew Plus/)
  assert.doesNotMatch(overdue, / disabled=""/)
  assert.equal(
    membershipStatus(
      [
        {
          ...props.currentEntitlement,
          autoRenew: false,
          expiresTime: now - 26 * HOUR_MS,
        },
      ],
      undefined,
      now
    ).overdueTier,
    null
  )
})

test('the membership panel only promises a return to Plus if renewal succeeds', () => {
  const view: MembershipGrantView = {
    startsDisabled: false,
    paid: null,
    remainingFreeMs: 0,
    recentAdditions: [],
    banked: [],
    active: {
      id: '1',
      tier: 'plus',
      endsTime: Date.UTC(2026, 11, 17, 20),
      source: 'trophy',
    },
    upgrade: {
      kind: 'upgrade',
      tier: 'plus',
      paidTier: 'basic',
      startsNow: true,
      durationMs: 3 * DAY_MS,
    },
    next: {
      kind: 'conditional',
      tier: 'basic',
      renewalTime: Date.UTC(2026, 11, 15, 20),
    },
  }
  const panel = (next: MembershipGrantView['next']) =>
    renderToStaticMarkup(
      <MembershipGrantsPanel
        view={{ ...view, next }}
        cancelling={false}
        turnOffRenewal={() => undefined}
      />
    )
  assert.match(
    panel(view.next),
    /Pro until Dec 17, then back to Plus if it renews on Dec 15\./
  )
  assert.doesNotMatch(panel(null), /back to Plus/)
})

test('a free Plus replacement discloses lost Pro credit during a Premium upgrade', (t) => {
  const now = Date.UTC(2026, 11, 14, 20)
  t.mock.method(Date, 'now', () => now)
  const grantView: MembershipGrantView = {
    startsDisabled: false,
    next: null,
    upgrade: null,
    paid: null,
    remainingFreeMs: 0,
    recentAdditions: [],
    banked: [],
    active: {
      id: '1',
      tier: 'premium',
      endsTime: now + DAY_MS,
      source: 'trophy',
    },
  }
  const currentEntitlement = {
    ...props.currentEntitlement,
    entitlementId: 'supporter-plus',
    expiresTime: now + 15 * DAY_MS,
  }
  const render = (tier: 'basic' | 'plus' | 'premium') =>
    renderToStaticMarkup(
      <PurchaseConfirmation
        {...props}
        tier={tier}
        currentTier="plus"
        currentEntitlement={currentEntitlement}
        grantView={grantView}
      />
    )
  const html = render('basic')
  assert.match(html, />Free</)
  assert.ok(
    html.includes(
      `Pro ends now. ${formatMoney(
        750
      )} of unused credit won&#x27;t carry over.`
    )
  )
  assert.match(html, /Premium days run as free upgrades/)
  assert.match(render('premium'), /Pro ends now\./)
  assert.doesNotMatch(render('premium'), /unused credit/)
  assert.doesNotMatch(render('plus'), /ends now|unused credit/)
})

test('the confirmed amount includes credit, and a new price waits for another click', () => {
  const confirmed: number[] = []
  const onConfirm = (price: number) => confirmed.push(price)
  const first = PurchaseConfirmation({ ...props, onConfirm })
  assert.match(renderToStaticMarkup(first), />Free</)
  const confirm = findConfirm(first)
  assert.ok(confirm)
  confirm()
  const updatedPrice = getChangedPrice(
    new APIError(409, 'Price changed', { price: 1 })
  )
  assert.equal(updatedPrice, 1)
  assert.equal(
    getChangedPrice(new APIError(409, 'Already renewing')),
    undefined
  )
  const changed = PurchaseConfirmation({ ...props, onConfirm, updatedPrice })
  const html = renderToStaticMarkup(changed)
  assert.ok(html.includes('The price changed. Check it and confirm again.'))
  assert.ok(html.includes('>' + formatMoney(1) + '<'))
  assert.deepEqual(confirmed, [0])
  const confirmNew = findConfirm(changed)
  assert.ok(confirmNew)
  confirmNew()
  assert.deepEqual(confirmed, [0, 1])
})

for (const active of [false, true]) {
  test(`paused extensions keep ${
    active ? 'running' : 'banked'
  } days saved`, () => {
    const grantView: MembershipGrantView = {
      startsDisabled: true,
      next: null,
      upgrade: null,
      paid: null,
      remainingFreeMs: 0,
      recentAdditions: [],
      active: active
        ? {
            id: '1',
            tier: 'basic',
            endsTime: Date.now() + DAY_MS,
            source: 'trophy',
          }
        : null,
      banked: active
        ? []
        : [{ id: '1', tier: 'basic', days: 1, reason: 'Paused' }],
    }
    const html = renderToStaticMarkup(
      <PurchaseConfirmation
        {...props}
        currentTier={active ? null : 'plus'}
        currentEntitlement={
          active
            ? null
            : { ...props.currentEntitlement, entitlementId: 'supporter-plus' }
        }
        grantView={grantView}
      />
    )
    assert.match(html, /stay saved until free days are enabled again/)
    assert.doesNotMatch(html, /run as free upgrades|free days add/)
  })
}

test('the same banked Pro days upgrade Plus, extend Pro or convert to Premium hours', () => {
  const grantView: MembershipGrantView = {
    startsDisabled: false,
    next: null,
    upgrade: null,
    paid: null,
    remainingFreeMs: 0,
    recentAdditions: [],
    active: null,
    banked: [{ id: '1', tier: 'plus', days: 3, reason: 'Ready' }],
  }
  const confirm = (tier: 'basic' | 'plus' | 'premium') =>
    renderToStaticMarkup(
      <PurchaseConfirmation
        {...props}
        currentTier={null}
        currentEntitlement={null}
        tier={tier}
        grantView={grantView}
      />
    )
  const basic = confirm('basic')
  assert.match(basic, /Pro days run as free upgrades/)
  assert.match(basic, /paid Plus time keeps running and renews as usual/)
  assert.doesNotMatch(basic, /free days add/)
  assert.match(confirm('plus'), /add 3 days to your Pro membership/)
  assert.match(confirm('premium'), /add 18 hours to your Premium membership/)
})
