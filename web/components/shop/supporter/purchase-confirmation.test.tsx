import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Children, isValidElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { APIError } from 'common/api/utils'
import { getMembershipPriceChange } from '../use-purchase-quote'
import { DAY_MS, HOUR_MS } from 'common/util/time'
import { formatMoney } from 'common/util/format'
import { MembershipGrantView } from 'common/membership-grants'
import { PurchaseConfirmation } from './purchase-confirmation'
import { membershipStatus } from './membership-status'
import { MembershipRenewal, SubscribeButton } from './subscribe-button'
import { PaymentList } from './subscription-history'
import { BenefitsTable } from './benefits-table'
import { MembershipGrantsPanel } from './membership-grants'

const emptyView: MembershipGrantView = {
  startsDisabled: false,
  next: null,
  upgrade: null,
  paid: null,
  remainingFreeMs: 0,
  recentAdditions: [],
  banked: [],
  active: null,
}

const props = {
  grantView: emptyView,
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
    const { checkout, renewalPending, overdueTier } = membershipStatus(
      entitlements,
      undefined,
      now
    )
    return renderToStaticMarkup(
      <>
        <MembershipRenewal
          {...checkout}
          renewalPending={renewalPending}
          overdueTier={overdueTier}
          disabled={false}
          onCancel={() => undefined}
        />
        {(!checkout.currentTier || !checkout.currentEntitlement?.autoRenew) && (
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
        )}
      </>
    )
  }
  assert.match(button(24), /Cancel renewal/)
  assert.match(button(24), /Plus renewal pending/)
  assert.doesNotMatch(button(24), /overdue/)
  assert.match(button(25), /Plus renewal is overdue/)
  assert.match(button(25), /Renew Plus/)
  const overdue = button(26)
  assert.match(overdue, /Plus renewal is overdue/)
  assert.match(overdue, />Cancel renewal</)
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
    },
  }
  const panel = (next: MembershipGrantView['next']) =>
    renderToStaticMarkup(<MembershipGrantsPanel view={{ ...view, next }} />)
  assert.match(
    panel(view.next),
    /Pro until Dec 17, then back to Plus if it renews\./
  )
  assert.doesNotMatch(panel(null), /back to Plus/)
  assert.match(
    panel(null),
    /<details[^>]*><summary.*Free membership days.*<\/summary>/
  )
  assert.doesNotMatch(panel(null), /<details[^>]* open|Cancel renewal/)
})

test('a paused plan can stop renewing independently of checkout and free grants', () => {
  const render = (autoRenew: boolean) =>
    renderToStaticMarkup(
      <MembershipRenewal
        currentTier={null}
        currentEntitlement={null}
        overdueTier={null}
        renewalPending={false}
        paused={{
          tier: 'plus',
          remainingMs: 2 * DAY_MS,
          daysLeft: 2,
          checkoutExpiresTime: Date.now() - DAY_MS,
          enabled: true,
          autoRenew,
        }}
        disabled={false}
        onCancel={() => undefined}
      />
    )
  assert.match(render(true), /Paid Pro paused/)
  assert.match(render(true), /2 days left/)
  assert.match(render(true), /Cancel renewal/)
  assert.match(render(false), /Auto-renewal off/)
  assert.doesNotMatch(render(false), /Cancel renewal/)
})

test('history distinguishes purchase and coverage dates, including credited changes', () => {
  const render = (status: 'paid' | 'refunded' | 'disputed') =>
    renderToStaticMarkup(
      <PaymentList
        payments={[
          {
            id: 1,
            kind: 'change',
            tier: 'basic',
            rail: 'mana',
            status,
            amountMana: 0,
            purchasedTime: Date.UTC(2026, 11, 30, 20),
            periodStart: Date.UTC(2027, 0, 1, 20),
            periodEnd: Date.UTC(2027, 1, 1, 20),
          },
        ]}
      />
    )
  for (const status of ['refunded', 'disputed'] as const) {
    const row = render(status)
    assert.ok(row.includes(status))
    assert.match(row, /Original period/)
    assert.doesNotMatch(row, /Paid period/)
  }
  const html = render('paid')
  assert.match(html, /Paid period/)
  assert.match(html, /Changed plan Dec 30, 2026/)
  assert.match(html, /Jan 1, 2027 – Feb 1, 2027/)
  assert.ok(html.includes(`${formatMoney(0)} · Mana`))
  assert.match(
    renderToStaticMarkup(<PaymentList payments={[]} />),
    /No subscription payments yet/
  )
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

test('a paused Pro plan waits for the owner view and offers retry on failure', (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const free = {
    ...props.currentEntitlement,
    autoRenew: false,
    metadata: { membershipGrantId: '1' },
  }
  const render = (grantView?: MembershipGrantView, onRetry?: () => void) =>
    renderToStaticMarkup(
      <PurchaseConfirmation
        {...props}
        {...membershipStatus([free], grantView, now).checkout}
        tier="basic"
        grantView={grantView}
        onRetry={onRetry}
      />
    )
  const loading = render()
  assert.match(loading, /Loading membership/)
  assert.doesNotMatch(loading, /Confirm Purchase|>Purchase<|Try again/)
  const failed = render(undefined, () => undefined)
  assert.match(failed, /load your membership/)
  assert.match(failed, />Try again</)
  assert.doesNotMatch(failed, /Confirm Purchase|>Purchase</)
  const ready = render({
    ...emptyView,
    active: {
      id: '1',
      tier: 'premium',
      endsTime: free.expiresTime,
      source: 'trophy',
    },
    paid: {
      tier: 'plus',
      enabled: true,
      daysLeft: 15,
      remainingMs: 15 * DAY_MS,
      checkoutExpiresTime: now + 15 * DAY_MS,
      autoRenew: true,
    },
  })
  assert.match(ready, />Downgrade</)
  assert.ok(
    ready.includes(`Pro ends now. ${formatMoney(750)} of unused credit`)
  )
})

test('a revised downgrade quote expires when seven free Pro days arrive', (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const confirmed: number[][] = []
  const currentEntitlement = {
    ...props.currentEntitlement,
    entitlementId: 'supporter-plus',
    expiresTime: now + 6 * DAY_MS,
  }
  const purchase = {
    ...props,
    tier: 'basic' as const,
    currentTier: 'plus' as const,
    currentEntitlement,
    onConfirm: (price: number, lost: number) => confirmed.push([price, lost]),
  }
  const first = PurchaseConfirmation(purchase)
  assert.match(renderToStaticMarkup(first), />Free</)
  const confirm = findConfirm(first)
  assert.ok(confirm)
  confirm()
  const change = getMembershipPriceChange(
    new APIError(409, 'Price changed', { price: 1, lostCredit: 0 }),
    currentEntitlement
  )
  assert.equal(change?.updatedPrice, 1)
  assert.equal(
    getMembershipPriceChange(new APIError(409, 'Already renewing')),
    undefined
  )
  const changed = PurchaseConfirmation({ ...purchase, ...change })
  const html = renderToStaticMarkup(changed)
  assert.match(html, /price or credit changed. Please confirm again/)
  assert.ok(html.includes('>' + formatMoney(1) + '<'))
  assert.deepEqual(confirmed, [[0, 0]])
  const confirmNew = findConfirm(changed)
  assert.ok(confirmNew)
  confirmNew()
  assert.deepEqual(confirmed, [
    [0, 0],
    [1, 0],
  ])

  // Either the entitlement refresh or the server response can arrive first.
  const extended = PurchaseConfirmation({
    ...purchase,
    ...change,
    currentEntitlement: {
      ...currentEntitlement,
      expiresTime: now + 13 * DAY_MS,
    },
  })
  const repriced = PurchaseConfirmation({
    ...purchase,
    ...getMembershipPriceChange(
      new APIError(409, 'Credit changed', { price: 0, lostCredit: 583 }),
      currentEntitlement
    ),
  })
  for (const result of [extended, repriced]) {
    const markup = renderToStaticMarkup(result)
    assert.match(markup, />Free</)
    assert.ok(markup.includes(`${formatMoney(583)} of unused credit`))
    const accept = findConfirm(result)
    assert.ok(accept)
    accept()
    assert.deepEqual(confirmed.at(-1), [0, 583])
  }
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
