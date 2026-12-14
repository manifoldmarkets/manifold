import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { getMembershipGrantView } from 'common/membership-grants'
import {
  getTrophyDefinition,
  getTrophyPrizeStanding,
  TrophyPrizeAccount,
} from 'common/trophies'
import { DAY_MS, HOUR_MS } from 'common/util/time'
import { formatMoney } from 'common/util/format'
import {
  describePrize,
  getPrizeChipParts,
  getTrophyRowPrize,
  TrophyPrizeChip,
} from './trophy-prize-chip'

const now = Date.now()
const paid = {
  enabled: true,
  entitlementId: 'supporter-plus',
  autoRenew: true,
  expiresTime: now + DAY_MS,
  grantedTime: now - 29 * DAY_MS,
}
const grants = getMembershipGrantView({ paid, free: null }, [], now)
const account: TrophyPrizeAccount = {
  standing: getTrophyPrizeStanding('plus'),
  isStarterAccount: true,
  noPrize: [],
  entitlements: [paid],
  grants,
}

test('Days Active Claim includes unpaid lower milestones, while Next only shows its own reward', () => {
  const definition = getTrophyDefinition('starter-days')!
  const display = (id: string, actionable: boolean) =>
    describePrize(
      getTrophyRowPrize(
        definition,
        definition.milestones.find((m) => m.id === id)!,
        [],
        account,
        actionable
      ),
      account
    ).parts
  assert.deepEqual(display('five-days', true), [
    formatMoney(150),
    '1 🧊',
    '+1d to your Pro',
  ])
  assert.deepEqual(display('full-week', true), [
    formatMoney(300),
    '1 🧊',
    '+1d to your Pro',
  ])
  assert.deepEqual(display('ten-days', true), [
    formatMoney(300),
    '1 🧊',
    '+1.4d to your Pro',
  ])
  assert.deepEqual(display('five-days', false), [
    formatMoney(100),
    '+9.6h to your Pro',
  ])
  assert.deepEqual(display('full-week', false), [formatMoney(150)])
})

test('a paid account sees the same loaded preview in the chip, accessible copy and unlock text', () => {
  const prize = {
    mana: 50,
    freezes: 0,
    membership: [{ tier: 'plus' as const, days: 3 }],
  }
  for (const entitlementId of ['supporter-basic', 'supporter-premium']) {
    const entitlements = [{ ...paid, entitlementId }]
    const loading = {
      ...account,
      entitlements,
      grants: undefined,
      grantsLoading: true,
    }
    const markup = (snapshot: TrophyPrizeAccount) =>
      renderToStaticMarkup(<TrophyPrizeChip prize={prize} account={snapshot} />)
    assert.deepEqual(describePrize(prize, loading).parts, [formatMoney(50)])
    assert.deepEqual(describePrize(prize, { ...loading, grants }).parts, [
      formatMoney(50),
    ])
    assert.deepEqual(
      describePrize(prize, { ...account, grants: undefined }).parts,
      [formatMoney(50)]
    )
    assert.doesNotMatch(markup(loading), /upgrade|renews|3d Pro|18h/)
    const paused = {
      ...account,
      entitlements,
      grants: { ...grants, startsDisabled: true },
    }
    assert.deepEqual(describePrize(prize, paused).parts, [
      formatMoney(50),
      '3d Pro saved',
    ])
    assert.match(markup(paused), /3 days of Pro saved for later/)
    const waiting = {
      ...account,
      entitlements,
      grants: { ...grants, hasPendingRewards: true },
    }
    assert.match(markup(waiting), /after your pending rewards/)
    assert.deepEqual(describePrize(prize, waiting).parts, [
      formatMoney(50),
      '3d Pro later',
    ])
    const loaded = { ...account, entitlements }
    const expected =
      entitlementId === 'supporter-basic'
        ? '3d Pro upgrade'
        : '+18h to your Premium'
    assert.ok(markup(loaded).includes(expected))
    assert.deepEqual(describePrize(prize, loaded).parts, [
      formatMoney(50),
      expected,
    ])
  }
})

test('the claimed line uses the receipt instead of the nominal three Pro days', () => {
  const parts = getPrizeChipParts({
    mana: 0,
    freezes: 0,
    membership: [
      {
        tier: 'plus',
        days: 3,
        benefit: {
          kind: 'extension',
          tier: 'plus',
          durationMs: 3 * DAY_MS,
          paidTier: 'premium',
          appliedMs: 18 * HOUR_MS,
          autoRenew: false,
          renewalDue: false,
        },
      },
    ],
  })
  assert.deepEqual(parts, ['+18h to your Premium'])
})
