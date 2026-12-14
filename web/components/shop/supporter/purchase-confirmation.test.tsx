import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Children, isValidElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { APIError } from 'common/api/utils'
import { getChangedPrice } from '../use-purchase-quote'
import { DAY_MS } from 'common/util/time'
import { formatMoney } from 'common/util/format'
import { MembershipGrantView } from 'common/membership-grants'
import { PurchaseConfirmation } from './purchase-confirmation'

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
  daysRemaining: 8,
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
    assert.match(html, /stay saved and will be added later/)
    assert.doesNotMatch(
      html,
      /plus your free days|will be added to this membership/
    )
  })
}
