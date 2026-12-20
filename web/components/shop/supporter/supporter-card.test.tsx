import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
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

test('the shop card links an overdue Plus renewal to membership management', (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const render = (hoursOverdue: number, autoRenew = true) => {
    const user = {
      id: 'member',
      name: 'Member',
      entitlements: [
        {
          userId: 'member',
          entitlementId: 'supporter-basic',
          enabled: true,
          autoRenew,
          grantedTime: now - 750 * HOUR_MS,
          expiresTime: now - hoursOverdue * HOUR_MS,
        },
      ],
    }
    return renderToStaticMarkup(
      <AuthContext.Provider value={{ user, authLoaded: true } as AuthUser}>
        <SupporterCard />
      </AuthContext.Provider>
    )
  }
  assert.match(
    render(26),
    /<a [^>]*href="\/membership"[^>]*>Plus renewal overdue · <span[^>]*>Manage<\/span><\/a>/
  )
  assert.doesNotMatch(render(24), /renewal overdue/)
  assert.match(render(24), /href="\/membership\?tier=basic"/)
  assert.doesNotMatch(render(26, false), /renewal overdue/)
})
