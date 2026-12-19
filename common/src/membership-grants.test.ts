import {
  capGrantDuration,
  getMembershipGrantView,
  getActivePaidSupporterEntitlement,
  getPaidSupporterEntitlement,
  GrantSupporterRow,
  MAX_FREE_MEMBERSHIP_HELD_MS,
  MembershipGrant,
  membershipChangeCredit,
  membershipExtensionMs,
  membershipExtensionMessage,
  membershipUpgradeMessage,
  nextMembershipMessage,
  planGrantEnd,
  planGrantStart,
  planGrantTransition,
} from './membership-grants'
import {
  RENEWAL_GRACE_PERIOD_MS,
  SUPPORTER_TIERS,
  SupporterTier,
  TIER_ORDER,
} from './supporter-config'
import { DAY_MS, HOUR_MS } from './util/time'
import {
  membershipPrizeText,
  previewMembershipPrize,
  summarizeMembershipPreviews,
} from './membership-prize'
import { getTrophyPrizeStanding } from './trophies'

const now = Date.UTC(2026, 10, 25)
const grant = (props: Partial<MembershipGrant> = {}): MembershipGrant => ({
  id: '1',
  userId: 'member',
  tier: 'plus',
  durationMs: 3 * DAY_MS,
  grantedMs: 3 * DAY_MS,
  source: 'trophy',
  sourceId: 'net-worth/whale',
  status: 'banked',
  createdTime: now - 200,
  startedTime: null,
  endsTime: null,
  endedTime: null,
  appliedTime: null,
  appliedTier: null,
  appliedMs: null,
  appliedFrom: null,
  appliedTo: null,
  pausedPaid: null,
  note: null,
  ...props,
})
const row = (
  tier: SupporterTier,
  remaining: number,
  autoRenew = true
): GrantSupporterRow => ({
  entitlementId: SUPPORTER_TIERS[tier].id,
  enabled: true,
  expiresTime: now + remaining,
  autoRenew,
  grantedTime: now - 40 * DAY_MS,
})
function activate(
  start: NonNullable<ReturnType<typeof planGrantStart>>
): MembershipGrant {
  return {
    ...start.grant,
    status: 'active',
    startedTime: now,
    endsTime: start.newRow.expiresTime!,
    pausedPaid: start.grant.pausedPaid,
  }
}

// These rows pre-date paid-first grants. New starts never snapshot paid time.
function legacyStart(
  paid: GrantSupporterRow,
  grants: MembershipGrant[],
  now: number
) {
  const start = planGrantStart(null, grants, now)!
  start.newRow.grantedTime = paid.grantedTime
  const pausedPaid = {
    rail: 'mana' as const,
    tier: TIER_ORDER.find((t) => SUPPORTER_TIERS[t].id === paid.entitlementId)!,
    remainingMs: paid.expiresTime! - now,
    grantedTime: paid.grantedTime,
    autoRenew: paid.autoRenew,
    enabled: paid.enabled,
  }
  return { ...start, pausedPaid, grant: { ...start.grant, pausedPaid } }
}

describe('paid membership extensions', () => {
  it.each([
    ['basic', 'basic', 20],
    ['basic', 'plus', 4],
    ['basic', 'premium', 1],
    ['plus', 'basic', 100],
    ['plus', 'plus', 20],
    ['plus', 'premium', 5],
    ['premium', 'basic', 400],
    ['premium', 'plus', 80],
    ['premium', 'premium', 20],
  ] as const)('converts 20 days of %s into %s', (tier, target, days) => {
    expect(membershipExtensionMs(20 * DAY_MS, tier, target)).toBe(days * DAY_MS)
  })

  it('floors once per grant, preserving exact safe quotients', () => {
    expect(membershipExtensionMs(24 * DAY_MS, 'basic', 'plus')).toBe(
      4.8 * DAY_MS
    )
    expect(membershipExtensionMs(19, 'basic', 'premium')).toBe(0)
    expect(membershipExtensionMs(39, 'basic', 'premium')).toBe(1)
    const max = Number.MAX_SAFE_INTEGER
    expect(membershipExtensionMs(max, 'premium', 'premium')).toBe(max)
    expect(membershipExtensionMs(max, 'basic', 'plus')).toBe(1801439850948198)
    expect(() => membershipExtensionMs(max, 'premium', 'basic')).toThrow()
  })

  it.each([NaN, Infinity, -Infinity, 0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid duration %p',
    (ms) => {
      expect(() => membershipExtensionMs(ms, 'basic', 'plus')).toThrow()
    }
  )

  it('credits exactly M400 for 24 Plus days converted to 4.8 Pro days', () => {
    const converted = membershipExtensionMs(24 * DAY_MS, 'basic', 'plus')
    expect(
      membershipChangeCredit(row('plus', converted), 'supporter-premium', now)
    ).toBe(400)
  })

  it.each([now - DAY_MS, now])(
    'says renewal is still due at expiry %i',
    (expiry) => {
      expect(
        membershipExtensionMessage(
          [{ tier: 'plus', durationMs: DAY_MS, appliedMs: DAY_MS }],
          'plus',
          expiry,
          true,
          now
        )
      ).toBe(
        '1 free day added to your Pro membership. It is still due to renew.'
      )
    }
  )

  it('describes the added days and the new Pacific date', () => {
    const end = Date.UTC(2027, 0, 13, 3)
    expect(
      membershipExtensionMessage(
        [{ tier: 'plus', durationMs: 14 * DAY_MS, appliedMs: 14 * DAY_MS }],
        'plus',
        end,
        true,
        now
      )
    ).toBe('14 free days added to your Pro membership. It now renews Jan 12.')
    expect(
      membershipExtensionMessage(
        [{ tier: 'plus', durationMs: 3 * DAY_MS, appliedMs: 18 * HOUR_MS }],
        'premium',
        end,
        false
      )
    ).toBe(
      '3 free Pro days added as 18 Premium hours. Your Premium membership now ends Jan 12.'
    )
  })
})

describe('membership grant transitions', () => {
  it('starts only higher free tiers over a current or renewing paid tier', () => {
    for (const tier of TIER_ORDER)
      for (const paid of TIER_ORDER) {
        const grants = [grant({ tier })]
        for (const current of [
          row(paid, 1, false),
          row(paid, 0),
          row(paid, -50 * HOUR_MS),
        ]) {
          const upgrade =
            SUPPORTER_TIERS[tier].order > SUPPORTER_TIERS[paid].order
          expect(!!planGrantStart(current, grants, now)).toBe(upgrade)
          expect(
            getMembershipGrantView({ paid: current, free: null }, grants, now)
              .banked[0].reason
          ).toBe(
            upgrade
              ? 'Ready to start.'
              : 'Waiting to be added to your membership.'
          )
        }
        const start = planGrantStart(row(paid, 0, false), grants, now)!
        expect(start.grant.tier).toBe(tier)
        expect(start).not.toHaveProperty('pausedPaid')
        expect(planGrantEnd(activate(start), now + 3 * DAY_MS)).toEqual({
          newRow: null,
        })
      }
  })
  it('conserves paid milliseconds and credit across tier pairs, cancellations and scheduler delays', () => {
    let seed = 12345
    const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0)
    for (const oldTier of TIER_ORDER)
      for (const tier of TIER_ORDER)
        for (let i = 0; i < 40; i++) {
          const sample = random()
          const remaining = [
            sample + 1,
            -(sample % (25 * HOUR_MS)),
            -25 * HOUR_MS - sample,
          ][i % 3]
          const paid = {
            ...row(oldTier, remaining, i % 2 === 0),
            enabled: i % 4 < 2,
          }
          const banked = grant({
            tier,
            durationMs: (random() % MAX_FREE_MEMBERSHIP_HELD_MS) + 1,
          })
          const start = legacyStart(paid, [banked], now)
          const active = activate(start)
          expect(start.newRow).toMatchObject({
            expiresTime: now + banked.durationMs,
            autoRenew: false,
            grantedTime: paid.grantedTime,
          })
          expect(
            planGrantStart(start.newRow, [active, grant({ id: '2' })], now)
          ).toBeNull()
          expect(planGrantEnd(active, active.endsTime! - 1)).toBeNull()
          const end = active.endsTime! + random()
          const cancelledWhilePaused = i % 5 === 0
          if (cancelledWhilePaused) active.pausedPaid!.autoRenew = false
          const autoRenew = paid.autoRenew && !cancelledWhilePaused
          const restored = planGrantEnd(active, end)!.newRow
          expect(start.pausedPaid?.remainingMs).toBe(remaining)
          expect(restored).toEqual({
            ...paid,
            autoRenew,
            ...(remaining <= 0 &&
              !autoRenew && {
                expiresTimeText: new Date(now + remaining).toISOString(),
              }),
            expiresTime:
              remaining > 0 || autoRenew ? end + remaining : paid.expiresTime,
          })
          for (const target of TIER_ORDER) {
            const id = SUPPORTER_TIERS[target].id
            expect(membershipChangeCredit(start.newRow, id, now)).toBe(0)
            expect(membershipChangeCredit(restored, id, end)).toBe(
              membershipChangeCredit(paid, id, now)
            )
          }
          const used = { ...active, status: 'used' as const }
          expect(planGrantEnd(used, end)).toBeNull()
          expect(
            planGrantTransition({ paid: restored, free: null }, [used], end)
              .start
          ).toBeNull()
        }
  })

  it('credits paid fractional days at the shop price only on a tier change', () => {
    const paid = row('plus', 1.5 * DAY_MS)
    expect(membershipChangeCredit(paid, 'supporter-premium', now)).toBe(125)
    expect(membershipChangeCredit(paid, 'supporter-plus', now)).toBe(0)
    const start = planGrantStart(null, [grant()], now)!
    expect(membershipChangeCredit(start.newRow, 'supporter-premium', now)).toBe(
      0
    )
  })

  it('picks highest tier, then oldest receipt, then identity on timestamp ties', () => {
    const banked = [
      grant(),
      grant({ id: '12', tier: 'premium' }),
      grant({ id: '4', tier: 'premium' }),
      grant({ id: '5', tier: 'premium', createdTime: now - 500 }),
    ]
    expect(planGrantStart(null, banked, now)?.grant.id).toBe('5')
    expect(planGrantStart(null, banked.slice(0, 3), now)?.grant.id).toBe('4')
  })

  it.each([
    [true, DAY_MS, ', then back to Plus if it renews.'],
    [true, -DAY_MS, ', then back to Plus if it renews.'],
    [false, DAY_MS, '.'],
    [false, 4 * DAY_MS, ', then back to your Plus.'],
  ] as const)(
    'describes the return after Pro with renewal %s and %s ms of Plus',
    (renew, remaining, suffix) => {
      const paid = row('basic', remaining, renew)
      const start = planGrantStart(paid, [grant()], now)!
      const view = getMembershipGrantView(
        { paid, free: start.newRow },
        [activate(start)],
        now
      )
      expect(
        membershipUpgradeMessage(view.active!, view.active!.endsTime, view.next)
      ).toBe("You're on Pro until Nov 27" + suffix)
      if (view.next?.kind === 'conditional')
        expect(nextMembershipMessage(view.next)).toBe(
          "You'll return to Plus if it renews."
        )
    }
  )

  it('previews a pending renewal and restores exactly one millisecond of grace', () => {
    const grace = row('premium', -25 * HOUR_MS + 1)
    expect(planGrantStart(grace, [grant()], now)).toBeNull()
    const start = legacyStart(grace, [grant({ tier: 'premium' })], now)
    const active = activate(start)
    expect(
      getMembershipGrantView({ free: start.newRow, paid: null }, [active], now)
        .next
    ).toEqual({
      kind: 'renewal',
      tier: 'premium',
    })
    expect(active.pausedPaid?.remainingMs).toBe(-25 * HOUR_MS + 1)
    expect(planGrantEnd(active, active.endsTime!)?.newRow).toEqual({
      ...grace,
      expiresTime: active.endsTime! - 25 * HOUR_MS + 1,
    })
  })

  it('ends a legacy grant after grace and restores the outstanding higher-tier renewal', () => {
    for (const overdue of [-25 * HOUR_MS, -50 * HOUR_MS]) {
      const paid = row('premium', overdue)
      const start = legacyStart(paid, [grant({ tier: 'basic' })], now)
      expect(start.pausedPaid).toMatchObject({
        tier: 'premium',
        remainingMs: overdue,
        autoRenew: true,
      })
      const active = activate(start)
      expect(
        getMembershipGrantView(
          { free: start.newRow, paid: null },
          [active],
          now
        )
      ).toMatchObject({
        paid: { daysLeft: 0 },
        next: { kind: 'renewal', tier: 'premium' },
      })
      expect(planGrantEnd(active, active.endsTime!)?.newRow).toEqual({
        ...paid,
        expiresTime: active.endsTime! + overdue,
      })
    }
  })

  it.each([-HOUR_MS, DAY_MS])(
    'preserves a disabled renewing row with %i ms remaining',
    (remaining) => {
      const paid = { ...row('premium', remaining), enabled: false }
      const start = legacyStart(paid, [grant({ tier: 'basic' })], now)
      const active = activate(start)
      expect(
        getMembershipGrantView(
          { free: start.newRow, paid: null },
          [active],
          now
        ).next
      ).toEqual(remaining <= 0 ? { kind: 'renewal', tier: 'premium' } : null)
      expect(planGrantEnd(active, active.endsTime!)?.newRow).toEqual({
        ...paid,
        expiresTime: active.endsTime! + remaining,
      })
    }
  )

  it.each([-25 * HOUR_MS, 0])(
    'restores a lapsed non-renewing row at its original expiry (%i ms from start)',
    (remaining) => {
      const lapsed = row('premium', remaining, false)
      const start = legacyStart(lapsed, [grant()], now)
      const active = activate(start)
      expect(start.pausedPaid).toMatchObject({
        tier: 'premium',
        remainingMs: remaining,
        autoRenew: false,
      })
      expect(
        getMembershipGrantView(
          { free: start.newRow, paid: null },
          [active],
          now
        ).next
      ).toBeNull()
      expect(planGrantEnd(active, active.endsTime!)?.newRow).toEqual({
        ...lapsed,
        expiresTimeText: new Date(now + remaining).toISOString(),
      })
    }
  )

  it('restores a legacy paid snapshot before even a higher free tier', () => {
    const start = legacyStart(row('plus', 123456), [grant()], now)
    const active = activate(start)
    active.pausedPaid!.autoRenew = false
    const end = active.endsTime! + 604321
    const transition = planGrantTransition(
      { free: start.newRow, paid: null },
      [active, grant({ id: '2', tier: 'premium' })],
      end
    )
    expect(transition.start?.benefit.kind).toBe('upgrade')
    expect(transition.restored).toMatchObject({
      autoRenew: false,
      expiresTime: end + 123456,
    })
  })

  it('shows active, waiting paid and banked time without exposing private notes', () => {
    const start = legacyStart(row('basic', DAY_MS + 1, false), [grant()], now)!
    const view = getMembershipGrantView(
      { free: start.newRow, paid: null },
      [activate(start), grant({ id: '2' })],
      now
    )
    expect(view.paid).toEqual({
      tier: 'basic',
      daysLeft: 2,
      enabled: true,
      remainingMs: DAY_MS + 1,
      checkoutExpiresTime: now + DAY_MS + 1,
      autoRenew: false,
    })
    expect(view.next).toEqual({ kind: 'free', tier: 'plus' })
    expect(view.active).toEqual({
      id: start.grant.id,
      tier: 'plus',
      endsTime: now + 3 * DAY_MS,
      source: 'trophy',
    })
    expect(view.banked[0]).toMatchObject({
      days: 3,
      reason: expect.stringMatching(/free days/),
    })
    expect(
      getMembershipGrantView(
        { paid: row('premium', DAY_MS), free: null },
        [grant()],
        now
      ).banked[0].reason
    ).toBe('Waiting to be added to your membership.')
  })

  it('keeps a grant banked behind a membership with no end date', () => {
    const permanent: GrantSupporterRow = {
      ...row('basic', 0),
      expiresTime: undefined,
    }
    expect(
      planGrantStart(permanent, [grant({ tier: 'premium' })], now)?.benefit.kind
    ).toBe('upgrade')
    expect(
      planGrantStart(permanent, [grant({ tier: 'basic' })], now)
    ).toBeNull()
    expect(
      getMembershipGrantView(
        { paid: permanent, free: null },
        [grant({ tier: 'basic' })],
        now
      ).banked[0].reason
    ).toBe('Your membership has no end date.')
  })

  it('rejects a ledger/row ownership mismatch before writing', () => {
    expect(() =>
      planGrantTransition(
        { paid: row('plus', DAY_MS), free: null },
        [grant({ status: 'active' })],
        now
      )
    ).toThrow(/disagree/)
  })
})

describe('membership prize previews', () => {
  const standing = getTrophyPrizeStanding('free')
  const prize = { tier: 'plus' as const, days: 3 }
  it.each([
    [null, '3d Pro', '3 days of Pro, free.'],
    ['plus', '+3d to your Pro', 'Your Pro renews 3 days later.'],
    ['basic', '3d Pro upgrade', "You're on Pro instead of Plus for 3 days."],
    [
      'premium',
      '+18h to your Premium',
      'Worth the same as 3 Pro days, so your Premium renews 18 hours later.',
    ],
  ] as const)('shows the real benefit for paid %s', (tier, line, hover) => {
    const [result] = previewMembershipPrize(
      [prize],
      {
        entitlements: tier ? [row(tier, DAY_MS)] : [],
        standing,
      },
      now
    )
    expect(membershipPrizeText(result)).toMatchObject({ line, hover })
  })

  it.each([
    [-RENEWAL_GRACE_PERIOD_MS + 1, true, true],
    [-RENEWAL_GRACE_PERIOD_MS, true, false],
    [-8 * DAY_MS, true, false],
    [0, false, false],
    [1, false, true],
  ] as const)(
    'Member and checkout agree on access at %s ms (auto-renew %s)',
    (offset, renew, active) => {
      const paid = row('plus', offset, renew)
      const free = planGrantStart(
        null,
        [grant({ tier: 'premium' })],
        now
      )!.newRow
      const entitlements = [free, paid]
      expect(getActivePaidSupporterEntitlement(entitlements, now)).toEqual(
        active ? paid : null
      )
      if (renew)
        expect(getPaidSupporterEntitlement(entitlements, now)).toEqual(paid)
      const [preview] = previewMembershipPrize(
        [{ tier: 'paid-tier', days: 7 }],
        { standing, entitlements },
        now
      )
      expect(preview.kind).toBe(active ? 'extension' : 'subscribe')
      if (!active)
        expect(membershipPrizeText(preview).hover).toContain(
          'Buy any membership'
        )
    }
  )

  it('shows only this claim’s 18h while adding pending Plus time to the Premium expiry', () => {
    const paid = row('premium', DAY_MS)
    const grants = {
      ...getMembershipGrantView({ paid, free: null }, [], now),
      pendingRewards: [
        { sourceId: 'season/one', tier: 'basic' as const, days: 1 },
      ],
    }
    const previews = previewMembershipPrize(
      [prize],
      { standing, entitlements: [paid], grants },
      now
    )
    expect(previews).toMatchObject([
      {
        kind: 'extension',
        appliedMs: 18 * HOUR_MS,
        expiresTime: now + DAY_MS + 19.2 * HOUR_MS,
      },
    ])
    expect(membershipPrizeText(previews[0]).line).toBe('+18h to your Premium')
  })

  it.each([
    [1, true],
    [3, false],
    [4, false],
  ] as const)(
    'orders a pending %s-day Pro prize by length then age before starting one upgrade',
    (days, startsNow) => {
      const paid = row('basic', DAY_MS)
      const grants = {
        ...getMembershipGrantView({ paid, free: null }, [], now),
        pendingRewards: [
          { sourceId: 'season/older', tier: 'plus' as const, days },
        ],
      }
      expect(
        previewMembershipPrize(
          [prize],
          { standing, entitlements: [paid], grants },
          now
        )
      ).toMatchObject([{ kind: 'upgrade', startsNow }])
    }
  )

  it('holds a pending Member reward when Premium expires before the Pro preview', () => {
    const paid = row('premium', DAY_MS, false)
    const grants = {
      ...getMembershipGrantView({ paid, free: null }, [], now),
      pendingRewards: [
        {
          sourceId: 'starter-membership/member',
          tier: 'premium' as const,
          days: 7,
        },
      ],
    }
    const [preview] = previewMembershipPrize(
      [prize],
      { standing, entitlements: [paid], grants },
      now + DAY_MS
    )
    expect(membershipPrizeText(preview).line).toBe('3d Pro')
  })

  it('rechecks the pending Member tier and 25-hour grace at preview time', () => {
    const paid = row('plus', DAY_MS)
    const grants = {
      ...getMembershipGrantView({ paid, free: null }, [], now),
      pendingRewards: [
        {
          sourceId: 'starter-membership/member',
          tier: 'premium' as const,
          days: 7,
        },
      ],
    }
    const account = { standing, entitlements: [paid], grants }
    const graceEnd = now + DAY_MS + RENEWAL_GRACE_PERIOD_MS
    expect(
      previewMembershipPrize([prize], account, graceEnd - 1)
    ).toMatchObject([{ kind: 'extension', expiresTime: now + 11 * DAY_MS }])
    expect(previewMembershipPrize([prize], account, graceEnd)).toMatchObject([
      { kind: 'extension', expiresTime: now + 4 * DAY_MS },
    ])
  })

  it('floors each pending part and counts a retried Member prize once', () => {
    const paid = row('plus', DAY_MS)
    const grants = {
      ...getMembershipGrantView({ paid, free: null }, [], now),
      pendingRewards: [
        {
          sourceId: 'starter-membership/member',
          tier: 'plus' as const,
          days: 7,
        },
        ...['a', 'b'].map((sourceId) => ({
          sourceId,
          tier: 'basic' as const,
          days: 9 / DAY_MS,
        })),
      ],
    }
    expect(
      previewMembershipPrize(
        [{ tier: 'paid-tier', days: 7 }],
        { standing, entitlements: [paid], grants },
        now
      )
    ).toMatchObject([
      {
        kind: 'extension',
        appliedMs: 7 * DAY_MS,
        expiresTime: now + 8 * DAY_MS + 2,
      },
    ])
  })

  it('floors hours and days, accumulating extensions against the paid row under a free tier', () => {
    const free = planGrantStart(null, [grant({ tier: 'premium' })], now)!.newRow
    const previews = previewMembershipPrize(
      [
        { tier: 'basic', days: 24 },
        { tier: 'paid-tier', days: 7 },
        { tier: 'premium', days: 2 },
      ],
      { standing, entitlements: [free, row('plus', DAY_MS, false)] },
      now
    )
    expect(previews).toMatchObject([
      {
        kind: 'extension',
        appliedMs: 4.8 * DAY_MS,
        expiresTime: now + 12.8 * DAY_MS,
        autoRenew: false,
      },
      {
        kind: 'extension',
        paidTier: 'plus',
        appliedMs: 7 * DAY_MS,
        expiresTime: now + 12.8 * DAY_MS,
      },
      { kind: 'upgrade', paidTier: 'plus', startsNow: false },
    ])
    expect(membershipPrizeText(previews[0]).line).toBe('+4.8d to your Pro')
    expect(membershipPrizeText(previews[0]).hover).toContain(
      'ends 4.8 days later'
    )
    for (const [durationMs, text] of [
      [3.6 * HOUR_MS, '3.6h'],
      [DAY_MS - 1, '23.9h'],
      [2 * DAY_MS - 1, '1.9d'],
      [1, '<0.1h'],
    ] as const)
      expect(
        membershipPrizeText({
          kind: 'free',
          tier: 'basic',
          durationMs,
          startsNow: true,
        }).line
      ).toBe(`${text} Plus`)
  })

  it('respects current free days and older receipts without letting a lower banked tier jump the queue', () => {
    const first = planGrantStart(null, [grant()], now)!
    const grants = getMembershipGrantView(
      { paid: null, free: first.newRow },
      [activate(first)],
      now
    )
    const parts = [prize, { tier: 'paid-tier' as const, days: 7 }]
    expect(
      previewMembershipPrize(parts, { standing, grants }, now)
    ).toMatchObject([
      { kind: 'free', startsNow: false },
      { kind: 'subscribe', durationMs: 7 * DAY_MS },
    ])
    expect(
      previewMembershipPrize([prize], { standing, grants }, now + 3 * DAY_MS)[0]
    ).toMatchObject({ kind: 'free', startsNow: true })
    const bank = getMembershipGrantView(
      { paid: null, free: null },
      [grant()],
      now
    )
    expect(
      previewMembershipPrize([prize], { standing, grants: bank }, now)[0]
    ).toMatchObject({ kind: 'free', startsNow: false })
    const queued = previewMembershipPrize(
      [prize, { tier: 'premium', days: 1 }, { tier: 'premium', days: 2 }],
      { standing, grants: bank },
      now
    )
    expect(queued).toMatchObject([
      { startsNow: false },
      { startsNow: false },
      { startsNow: true },
    ])
  })

  it('previews saved, paused and ineligible awards', () => {
    const paid = row('basic', DAY_MS)
    const grants = getMembershipGrantView({ paid, free: null }, [], now, true)
    expect(
      previewMembershipPrize(
        [prize],
        { standing, grants, entitlements: [paid] },
        now
      )[0].kind
    ).toBe('saved')
    for (const account of [
      { standing, isBot: true },
      { standing: getTrophyPrizeStanding('restricted') },
      { standing: getTrophyPrizeStanding('reduced') },
    ])
      expect(previewMembershipPrize([prize], account, now)).toEqual([
        { kind: 'none' },
      ])
    const [member] = previewMembershipPrize(
      [{ tier: 'paid-tier', days: 7 }],
      { standing },
      now
    )
    expect(membershipPrizeText(member).line).toBe('+7d on any plan you buy')
  })

  it('adds up converted parts before formatting and preserves the final renewal date', () => {
    const previews = previewMembershipPrize(
      [prize, prize],
      {
        standing,
        entitlements: [row('premium', DAY_MS)],
      },
      now
    )
    const [total] = summarizeMembershipPreviews(previews)
    expect(total).toMatchObject({
      kind: 'extension',
      appliedMs: 36 * HOUR_MS,
      expiresTime: now + 2.5 * DAY_MS,
    })
    expect(membershipPrizeText(total).line).toBe('+1.5d to your Premium')
    expect(previews[0]).toMatchObject({ appliedMs: 18 * HOUR_MS })
  })

  it('shows upgrades that start now and queued ones as one total', () => {
    const previews = previewMembershipPrize(
      [prize, prize],
      { standing, entitlements: [row('basic', DAY_MS)] },
      now
    )
    expect(previews).toMatchObject([
      { kind: 'upgrade', startsNow: true },
      { kind: 'upgrade', startsNow: false },
    ])
    const summary = summarizeMembershipPreviews(previews)
    expect(summary).toHaveLength(1)
    expect(summary[0]).toMatchObject({
      kind: 'upgrade',
      durationMs: 6 * DAY_MS,
      startsNow: true,
    })
    expect(membershipPrizeText(summary[0])).toMatchObject({
      line: '6d Pro upgrade',
      hover: "You're on Pro instead of Plus for 6 days.",
    })
    const queued = summarizeMembershipPreviews(
      previews.map((p) => ({ ...p, startsNow: false }))
    )
    expect(membershipPrizeText(queued[0]).line).toBe('6d Pro upgrade')
    expect(membershipPrizeText(queued[0]).hover).toContain(
      'after your current free days'
    )
  })
})

describe('membership holding cap', () => {
  const cap = MAX_FREE_MEMBERSHIP_HELD_MS
  it('counts only banked and unspent active time', () => {
    const held = [
      grant({ durationMs: cap - 100 }),
      grant({ id: '2', status: 'active', endsTime: now + 50 }),
      grant({ status: 'used' }),
      grant({ status: 'revoked' }),
    ]
    expect(capGrantDuration(49, held, now)).toEqual({
      durationMs: 49,
      reductionNote: null,
    })
    expect(capGrantDuration(50, held, now)).toEqual({
      durationMs: 50,
      reductionNote: null,
    })
    expect(capGrantDuration(75, held, now)).toEqual({
      durationMs: 50,
      reductionNote: expect.stringContaining('75 ms to 50 ms'),
    })
    expect(capGrantDuration(51, held, now + 1000).durationMs).toBe(51)
    expect(capGrantDuration(1, [grant({ durationMs: cap })], now)).toEqual({
      durationMs: 0,
      reductionNote: expect.stringContaining('0 ms'),
    })
  })

  it.each([NaN, Infinity, -Infinity, -1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid requested or banked duration %p',
    (invalid) => {
      expect(() => capGrantDuration(invalid, [], now)).toThrow()
      expect(() =>
        capGrantDuration(1, [grant({ durationMs: invalid })], now)
      ).toThrow()
      expect(() =>
        planGrantStart(null, [grant({ durationMs: invalid })], now)
      ).toThrow()
    }
  )

  it.each([Infinity, NaN, -Infinity])(
    'rejects non-finite expiry and paid remainder %p',
    (invalid) => {
      const started = legacyStart(row('basic', DAY_MS), [grant()], now)
      const active = activate(started)
      expect(() =>
        capGrantDuration(1, [{ ...active, endsTime: invalid }], now)
      ).toThrow()
      expect(() =>
        planGrantStart(
          { ...row('basic', 0), expiresTime: invalid },
          [grant()],
          now
        )
      ).toThrow()
      expect(() =>
        planGrantEnd(
          {
            ...active,
            pausedPaid: { ...active.pausedPaid!, remainingMs: invalid },
          },
          active.endsTime!
        )
      ).toThrow()
    }
  )
})
