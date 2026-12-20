import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { UserEntitlement } from 'common/shop/types'
import { HOUR_MS } from 'common/util/time'
import { AuthContext, type AuthUser } from 'web/components/auth-context'

// The shop page imports SVGs through Next's asset loader.
const svgLoader = require.extensions['.svg']
require.extensions['.svg'] = () => undefined
const { SupporterCard } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('web/pages/shop') as typeof import('web/pages/shop')
if (svgLoader) require.extensions['.svg'] = svgLoader
else delete require.extensions['.svg']

function renderCard(entitlement: UserEntitlement) {
  const user = { id: 'member', name: 'Member', entitlements: [entitlement] }
  return renderToStaticMarkup(
    <AuthContext.Provider value={{ user, authLoaded: true } as AuthUser}>
      <SupporterCard />
    </AuthContext.Provider>
  )
}

test('the shop card links an overdue Plus renewal to membership management', (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const render = (hoursOverdue: number, autoRenew = true) =>
    renderCard({
      userId: 'member',
      entitlementId: 'supporter-basic',
      enabled: true,
      autoRenew,
      grantedTime: now - 750 * HOUR_MS,
      expiresTime: now - hoursOverdue * HOUR_MS,
    })
  assert.match(
    render(26),
    /<a [^>]*href="\/membership"[^>]*>Plus renewal overdue · <span[^>]*>Manage<\/span><\/a>/
  )
  assert.match(render(24), /Manage Subscription/)
  assert.match(render(24), /Renewal pending/)
  assert.doesNotMatch(render(24), /renewal overdue/)
  assert.doesNotMatch(render(25), /Renewal pending/)
  assert.match(render(24), /href="\/membership\?tier=basic"/)
  assert.doesNotMatch(render(26, false), /renewal overdue/)
})

test('the shop links free benefits to membership without listing grant details', () => {
  const card = renderCard({
    userId: 'member',
    entitlementId: 'supporter-plus',
    enabled: true,
    autoRenew: false,
    grantedTime: Date.now(),
    expiresTime: Date.now() + 72 * HOUR_MS,
    metadata: { membershipGrantId: '123' },
  })
  assert.match(card, /Manifold Pro/)
  assert.match(card, /View membership/)
  assert.doesNotMatch(card, /days until|banked|renews|Resubscribe/i)
})
