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
import { SubscribeButton } from './subscribe-button'
import { BenefitsTable } from './benefits-table'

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
    const { checkout } = membershipStatus(entitlements, undefined, now)
    return renderToStaticMarkup(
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
    )
  }
  assert.match(button(24), /Cancel Subscription/)
  assert.match(button(25), /Renew Plus/)
  assert.match(button(26), /Renew Plus/)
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
