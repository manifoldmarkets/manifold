import { SUPPORTER_TIERS } from 'common/supporter-config'
import {
  TROPHY_DEFINITIONS,
  TROPHY_TIER_ORDER,
  isStarterTrophy,
} from 'common/trophies'
import {
  LIFETIME_PRIZES_BY_TIER,
  MILESTONE_PRIZES,
  NO_MANA_TROPHY_IDS,
  NO_PRIZE_TROPHY_IDS,
  TrophyPrize,
  addPrizeTotals,
  applyPrizeStanding,
  formatPrizeParts,
  getMilestonePrize,
  getPrizeStanding,
  getRecordedPrize,
  isEmptyPrizeTotal,
  totalPrizes,
} from 'common/trophy-prizes'

// Rough mana value of a prize, to check the colour schedule only climbs.
// A freeze is priced at M50 here; membership at the shop's monthly price.
const prizeValue = (p: TrophyPrize) => {
  const days = p.membership?.days ?? 0
  const tier = p.membership?.tier
  const monthly = tier && tier !== 'paid-tier' ? SUPPORTER_TIERS[tier].price : 0
  return (p.mana ?? 0) + (p.freezes ?? 0) * 50 + (days * monthly) / 30
}

const allPrizes = (): TrophyPrize[] => [
  ...Object.values(LIFETIME_PRIZES_BY_TIER),
  ...Object.values(MILESTONE_PRIZES).flatMap((byId) => Object.values(byId)),
]

describe('trophy prizes', () => {
  it('gives every paid starter milestone its own prize', () => {
    for (const def of TROPHY_DEFINITIONS.filter(isStarterTrophy)) {
      if (NO_PRIZE_TROPHY_IDS.includes(def.id)) continue
      for (const m of def.milestones) {
        expect([def.id, m.id, MILESTONE_PRIZES[def.id]?.[m.id]]).toEqual([
          def.id,
          m.id,
          expect.any(Object),
        ])
      }
    }
  })

  it('names only defined trophies and milestones in MILESTONE_PRIZES', () => {
    const defined = new Set(
      TROPHY_DEFINITIONS.flatMap((def) =>
        def.milestones.map((m) => `${def.id}/${m.id}`)
      )
    )
    const unknown = Object.entries(MILESTONE_PRIZES).flatMap(
      ([trophyId, byMilestone]) =>
        Object.keys(byMilestone)
          .map((milestoneId) => `${trophyId}/${milestoneId}`)
          .filter((key) => !defined.has(key))
    )
    expect(unknown).toEqual([])
    // An own prize is never empty: a typo there would pay nothing.
    for (const byMilestone of Object.values(MILESTONE_PRIZES)) {
      for (const prize of Object.values(byMilestone)) {
        expect(isEmptyPrizeTotal(totalPrizes([prize]))).toBe(false)
      }
    }
  })

  it('pays Best Season in membership days only, on every step', () => {
    const def = TROPHY_DEFINITIONS.find((d) => d.id === 'best-season')!
    for (const m of def.milestones) {
      const total = totalPrizes([
        getMilestonePrize(def.id, m, { isStarterAccount: false }),
      ])
      expect([m.id, total.mana, total.freezes]).toEqual([m.id, 0, 0])
      expect(total.membership.length).toBeGreaterThan(0)
    }
  })

  it('pays something for every lifetime milestone, for new and old accounts', () => {
    for (const def of TROPHY_DEFINITIONS.filter(
      (d) => !isStarterTrophy(d) && !NO_PRIZE_TROPHY_IDS.includes(d.id)
    )) {
      for (const m of def.milestones) {
        // Older accounts hold Newcomer automatically (getAutomaticClaims).
        const accounts = m.id === 'newcomer' ? [true] : [true, false]
        for (const isStarterAccount of accounts) {
          const total = totalPrizes([
            getMilestonePrize(def.id, m, { isStarterAccount }),
          ])
          expect([def.id, m.id, isEmptyPrizeTotal(total)]).toEqual([
            def.id,
            m.id,
            false,
          ])
        }
      }
    }
  })

  it('uses only finite, positive amounts and whole days and freezes', () => {
    for (const p of allPrizes()) {
      if (p.mana !== undefined) {
        expect(Number.isFinite(p.mana) && p.mana > 0).toBe(true)
      }
      if (p.freezes !== undefined) {
        expect(Number.isInteger(p.freezes) && p.freezes > 0).toBe(true)
      }
      if (p.membership) {
        expect(
          Number.isInteger(p.membership.days) && p.membership.days > 0
        ).toBe(true)
        expect(['basic', 'plus', 'premium', 'paid-tier']).toContain(
          p.membership.tier
        )
      }
    }
  })

  it('climbs in value with each colour', () => {
    const values = [...TROPHY_TIER_ORDER]
      .reverse()
      .map((tier) => prizeValue(LIFETIME_PRIZES_BY_TIER[tier]))
    for (let i = 1; i < values.length; i++) {
      expect(values[i]).toBeGreaterThanOrEqual(values[i - 1])
    }
  })

  it('pays nothing for Legacy Charity, to any account', () => {
    expect(NO_PRIZE_TROPHY_IDS).toEqual([
      'charity-donated',
      'starter-quests',
      'starter-loan-chest',
    ])
    expect(NO_MANA_TROPHY_IDS).not.toContain('charity-donated')
    expect(MILESTONE_PRIZES['charity-donated']).toBeUndefined()
    const def = TROPHY_DEFINITIONS.find((d) => d.id === 'charity-donated')!
    expect(def.milestones.length).toBeGreaterThan(0)
    for (const m of def.milestones) {
      for (const isStarterAccount of [true, false]) {
        expect([
          m.id,
          getMilestonePrize(def.id, m, { isStarterAccount }),
        ]).toEqual([m.id, {}])
      }
    }
  })

  it('pays no mana on Leagues or Account Age, except Newcomer for new accounts', () => {
    for (const def of TROPHY_DEFINITIONS.filter((d) =>
      NO_MANA_TROPHY_IDS.includes(d.id)
    )) {
      for (const m of def.milestones) {
        const prize = getMilestonePrize(def.id, m, { isStarterAccount: false })
        expect([def.id, m.id, prize.mana ?? 0]).toEqual([def.id, m.id, 0])
      }
    }
    // The swapped mana becomes a freeze.
    expect(
      getMilestonePrize(
        'leagues',
        { id: 'any', tier: 'gold' },
        { isStarterAccount: false }
      )
    ).toEqual({ freezes: 1, membership: { tier: 'plus', days: 3 } })
  })

  it('pays Charity Giveaways by colour with mana, and M100 back for the first M100 entry', () => {
    expect(NO_MANA_TROPHY_IDS).not.toContain('charity-giveaways')
    const def = TROPHY_DEFINITIONS.find((d) => d.id === 'charity-giveaways')!
    const prizes = def.milestones.map((m) =>
      getMilestonePrize(def.id, m, { isStarterAccount: false })
    )
    expect(def.milestones[0]).toMatchObject({
      id: 'entry-holder',
      threshold: 100,
    })
    expect(prizes[0]).toEqual({ mana: 100, freezes: 1 })
    expect(prizes.slice(1)).toEqual(
      def.milestones.slice(1).map((m) => LIFETIME_PRIZES_BY_TIER[m.tier])
    )
    expect(totalPrizes(prizes).mana).toBe(2_500)
  })

  it('pays Newcomer as mana to new accounts and nothing to older ones', () => {
    const newcomer = { id: 'newcomer', tier: 'green' as const }
    expect(
      getMilestonePrize('account-age', newcomer, { isStarterAccount: true })
    ).toEqual({ mana: 50 })
    expect(
      getMilestonePrize('account-age', newcomer, { isStarterAccount: false })
    ).toEqual({})
  })

  // Tod, 4 Dec: an account from before launch is paid for what it does after
  // launch. What it had done by then pays nothing: the launch backfill records
  // its Getting Started receipts, and it holds those Account Age milestones
  // automatically (getAutomaticClaims).
  it('pays accounts from before launch for Getting Started and Account Age, Newcomer aside', () => {
    const defs = TROPHY_DEFINITIONS.filter(
      (d) => isStarterTrophy(d) || d.id === 'account-age'
    )
    for (const def of defs) {
      for (const m of def.milestones) {
        const old = getMilestonePrize(def.id, m, { isStarterAccount: false })
        const fresh = getMilestonePrize(def.id, m, { isStarterAccount: true })
        if (NO_PRIZE_TROPHY_IDS.includes(def.id)) {
          expect(old).toEqual({})
          expect(fresh).toEqual({})
          expect(MILESTONE_PRIZES[def.id]).toBeUndefined()
          continue
        }
        if (m.id === 'newcomer') {
          expect(old).toEqual({})
          continue
        }
        expect([def.id, m.id, old]).toEqual([def.id, m.id, fresh])
        expect([def.id, m.id, isEmptyPrizeTotal(totalPrizes([old]))]).toEqual([
          def.id,
          m.id,
          false,
        ])
      }
    }
  })

  it('gives unknown starter milestones nothing rather than a colour prize', () => {
    expect(
      getMilestonePrize(
        'starter-trades',
        { id: 'not-a-milestone', tier: 'prismatic' },
        { isStarterAccount: true }
      )
    ).toEqual({})
  })

  it('applies account standing', () => {
    const total = totalPrizes([
      { mana: 100, freezes: 2, membership: { tier: 'basic', days: 3 } },
    ])
    expect(applyPrizeStanding(total, getPrizeStanding('free', 1))).toEqual(
      total
    )
    expect(applyPrizeStanding(total, getPrizeStanding('premium', 2))).toEqual(
      total
    )
    // Bonus-blocked, like flagged: held in full until the standing clears.
    expect(applyPrizeStanding(total, getPrizeStanding('reduced', 0.2))).toEqual(
      { mana: 0, freezes: 0, membership: [] }
    )
    expect(
      applyPrizeStanding(total, getPrizeStanding('restricted', 0))
    ).toEqual({ mana: 0, freezes: 0, membership: [] })
    expect(
      applyPrizeStanding(total, getPrizeStanding('free', Number.NaN))
    ).toEqual({ ...total, mana: 0 })
  })

  it('sums prizes and keeps each membership grant', () => {
    expect(
      totalPrizes([
        { mana: 50, freezes: 1 },
        { membership: { tier: 'basic', days: 2 } },
        { mana: 25, membership: { tier: 'basic', days: 1 } },
        { mana: Number.NaN, freezes: -1 },
      ])
    ).toEqual({
      mana: 75,
      freezes: 1,
      membership: [
        { tier: 'basic', days: 2 },
        { tier: 'basic', days: 1 },
      ],
    })
  })

  it('adds totals, rounding mana to 0.01 and ignoring bad amounts', () => {
    expect(addPrizeTotals([])).toEqual({ mana: 0, freezes: 0, membership: [] })
    expect(
      addPrizeTotals([
        { mana: 0.1, freezes: 1, membership: [{ tier: 'basic', days: 2 }] },
        { mana: 0.2, freezes: 2, membership: [] },
        { mana: Number.NaN, freezes: -3, membership: [] },
        { mana: 10, freezes: 0, membership: [{ tier: 'plus', days: 1 }] },
      ])
    ).toEqual({
      mana: 10.3,
      freezes: 3,
      membership: [
        { tier: 'basic', days: 2 },
        { tier: 'plus', days: 1 },
      ],
    })
  })

  it('reads what a reward row paid, leaving out days never given', () => {
    const row = {
      mana: '12.345',
      freezes: 2,
      membershipTier: 'plus',
      membershipDays: 3,
      membershipStatus: 'granted',
      membershipOutcome: 'started',
      membershipGrantedMs: String(3 * 24 * 60 * 60 * 1000),
    }
    expect(getRecordedPrize(row)).toEqual({
      mana: 12.35,
      freezes: 2,
      membership: [{ tier: 'plus', days: 3 }],
    })
    expect(
      getRecordedPrize({
        ...row,
        membershipStatus: 'pending',
        membershipOutcome: null,
        membershipGrantedMs: null,
      })
    ).toEqual(getRecordedPrize(row))
    // A grant the old holding cap cut shows what it held.
    expect(
      getRecordedPrize({
        ...row,
        membershipOutcome: 'capped',
        membershipGrantedMs: 1.5 * 24 * 60 * 60 * 1000,
      }).membership
    ).toEqual([{ tier: 'plus', days: 1.5 }])
    expect(
      getRecordedPrize({
        ...row,
        membershipOutcome: 'capped',
        membershipGrantedMs: null,
      }).membership
    ).toEqual([])
    expect(
      getRecordedPrize({ ...row, membershipStatus: 'skipped' }).membership
    ).toEqual([])
    expect(
      getRecordedPrize({ ...row, membershipTier: 'paid-tier' }).membership
    ).toEqual([])
    expect(
      getRecordedPrize({
        mana: 'NaN',
        freezes: null,
        membershipTier: null,
        membershipDays: null,
        membershipStatus: 'none',
        membershipOutcome: null,
        membershipGrantedMs: null,
      })
    ).toEqual({ mana: 0, freezes: 0, membership: [] })
  })

  it('formats prizes for display', () => {
    expect(
      formatPrizeParts(
        totalPrizes([
          { mana: 1_000, freezes: 2 },
          { membership: { tier: 'basic', days: 2 } },
          { membership: { tier: 'basic', days: 1 } },
          { membership: { tier: 'plus', days: 1 } },
        ])
      )
    ).toEqual(['M1,000', '2 freezes', '1 day of Pro', '3 days of Plus'])
    expect(formatPrizeParts(totalPrizes([{ mana: 0.2 }]))).toEqual(['M0.20'])
    expect(formatPrizeParts(totalPrizes([]))).toEqual([])
  })
})
