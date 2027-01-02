import {
  canClaimDailyFreeLoan,
  canTakeLoans,
  filterLoanEquityMetrics,
  getGeneralLoanHeadroom,
  getMidnightPacific,
  sizeGeneralLoan,
  sumExcludedPerpEquity,
} from './loans'

// Build minimal shapes — the helper only reads contractId and mechanism.
const metric = (contractId: string, extra?: Record<string, unknown>) => ({
  contractId,
  ...extra,
})

const contractsById = {
  perp1: { mechanism: 'perp' as const, token: 'MANA' as const },
  perp2: { mechanism: 'perp' as const, token: 'MANA' as const },
  cashPerp: { mechanism: 'perp' as const, token: 'CASH' as const },
  binary: { mechanism: 'cpmm-1' as const, token: 'MANA' as const },
  multi: { mechanism: 'cpmm-multi-1' as const, token: 'MANA' as const },
}

describe('canTakeLoans', () => {
  // Loans are borrowed against the user's own positions, so never-verified
  // accounts can take them like everyone else in good standing.
  it('allows never-verified users (bonusEligibility undefined)', () => {
    expect(canTakeLoans({})).toBe(true)
  })

  it('allows verified, grandfathered, and purchase/admin-granted users', () => {
    expect(canTakeLoans({ bonusEligibility: 'verified' })).toBe(true)
    expect(canTakeLoans({ bonusEligibility: 'grandfathered' })).toBe(true)
    expect(canTakeLoans({ bonusEligibility: 'eligible' })).toBe(true)
  })

  it('blocks admin-flagged accounts pending review', () => {
    expect(canTakeLoans({ bonusEligibility: 'requires_verification' })).toBe(
      false
    )
  })

  // 'ineligible' is written by superBanUserCore alongside permanent bans (and,
  // on older rows, by failed/expired iDenfy sessions). Allowing it would hand
  // loans back to superbanned accounts.
  it('blocks explicitly-ineligible accounts (superban, legacy failed KYC)', () => {
    expect(canTakeLoans({ bonusEligibility: 'ineligible' })).toBe(false)
  })

  // Bots self-exclude from bonuses, but that exclusion lives on isBot and the
  // bonus predicates — it must not reach through to borrowing. An unverified
  // bot borrows; the deny states still apply, bot or not.
  it('ignores bot status', () => {
    expect(canTakeLoans({ isBot: true } as any)).toBe(true)
    expect(
      canTakeLoans({ isBot: true, bonusEligibility: 'verified' } as any)
    ).toBe(true)
    expect(
      canTakeLoans({ isBot: true, bonusEligibility: 'ineligible' } as any)
    ).toBe(false)
    expect(
      canTakeLoans({
        isBot: true,
        bonusEligibility: 'requires_verification',
      } as any)
    ).toBe(false)
  })
})

describe('filterLoanEquityMetrics', () => {
  it('excludes perp positions from loan equity', () => {
    const metrics = [
      metric('perp1'),
      metric('binary'),
      metric('multi'),
      metric('perp2'),
    ]
    const result = filterLoanEquityMetrics(metrics, contractsById)
    expect(result.map((m) => m.contractId)).toEqual(['binary', 'multi'])
  })

  it('returns all metrics when none are perps', () => {
    const metrics = [metric('binary'), metric('multi')]
    expect(filterLoanEquityMetrics(metrics, contractsById)).toEqual(metrics)
  })

  it('returns empty for all-perp portfolios', () => {
    const metrics = [metric('perp1'), metric('perp2')]
    expect(filterLoanEquityMetrics(metrics, contractsById)).toEqual([])
  })

  it('keeps metrics whose contract is missing from the map', () => {
    const metrics = [metric('unknown'), metric('perp1')]
    const result = filterLoanEquityMetrics(metrics, contractsById)
    expect(result.map((m) => m.contractId)).toEqual(['unknown'])
  })

  it('preserves metric fields and order', () => {
    const metrics = [
      metric('multi', { answerId: 'a', payout: 100 }),
      metric('perp1', { payout: 5000 }),
      metric('binary', { payout: 50 }),
    ]
    const result = filterLoanEquityMetrics(metrics, contractsById)
    expect(result).toEqual([
      { contractId: 'multi', answerId: 'a', payout: 100 },
      { contractId: 'binary', payout: 50 },
    ])
  })
})

describe('sumExcludedPerpEquity', () => {
  it('sums the perp payout left out of the equity base', () => {
    const metrics = [
      metric('perp1', { payout: 5000 }),
      metric('binary', { payout: 50 }),
      metric('perp2', { payout: 250 }),
    ]
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(5250)
  })

  it('is zero when the portfolio holds no perps', () => {
    const metrics = [metric('binary', { payout: 50 }), metric('multi', {})]
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(0)
  })

  it('only counts perps of the requested token', () => {
    const metrics = [
      metric('perp1', { payout: 100 }),
      metric('cashPerp', { payout: 900 }),
    ]
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(100)
    expect(sumExcludedPerpEquity(metrics, contractsById, 'CASH')).toEqual(900)
  })

  it('ignores non-finite payouts rather than returning NaN', () => {
    const metrics = [
      metric('perp1', { payout: NaN }),
      metric('perp2', { payout: 300 }),
    ]
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(300)
  })

  it('never reports a negative excluded value', () => {
    const metrics = [metric('perp1', { payout: -40 })]
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(0)
  })

  it('agrees with what filterLoanEquityMetrics drops', () => {
    const metrics = [
      metric('perp1', { payout: 700 }),
      metric('binary', { payout: 50 }),
    ]
    const kept = filterLoanEquityMetrics(metrics, contractsById)
    expect(kept.map((m) => m.contractId)).toEqual(['binary'])
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(700)
  })
})

describe('getGeneralLoanHeadroom', () => {
  it('leaves room under the total and daily limits', () => {
    expect(getGeneralLoanHeadroom(1000, 1, 300, 40)).toEqual({
      maxLoan: 1000,
      dailyLimit: 100,
      availableTotal: 700,
      availableToday: 60,
    })
  })

  it('never goes negative', () => {
    const headroom = getGeneralLoanHeadroom(1000, 1, 1200, 150)
    expect(headroom.availableTotal).toBe(0)
    expect(headroom.availableToday).toBe(0)
  })
})

describe('sizeGeneralLoan', () => {
  // Here (d - t) + t rounds above d, so the old `todayLoans + amount >
  // dailyLimit` check rejected the exact figure get-next-loan-amount had
  // just shown.
  it('accepts the exact headroom it reported despite float rounding', () => {
    const todayLoans = 340.937559505199
    const headroom = getGeneralLoanHeadroom(9097.196438903555, 1, 0, todayLoans)
    expect(todayLoans + headroom.availableToday).toBeGreaterThan(
      headroom.dailyLimit
    )
    expect(sizeGeneralLoan(headroom.availableToday, false, headroom)).toEqual({
      loanAmount: headroom.availableToday,
    })
  })

  it('lends an amount within the headroom unchanged', () => {
    const headroom = { availableTotal: 700, availableToday: 60 }
    expect(sizeGeneralLoan(59.5, false, headroom)).toEqual({ loanAmount: 59.5 })
    expect(sizeGeneralLoan(59.5, true, headroom)).toEqual({ loanAmount: 59.5 })
  })

  it('rejects an exact amount over the headroom, naming the limit', () => {
    expect(
      sizeGeneralLoan(701, false, { availableTotal: 700, availableToday: 800 })
    ).toEqual({ exceeded: 'total' })
    expect(
      sizeGeneralLoan(60.01, false, { availableTotal: 700, availableToday: 60 })
    ).toEqual({ exceeded: 'daily' })
  })

  describe('with clampToLimit', () => {
    it('cuts a stale max down to the live limit', () => {
      // The modal showed 15.29 available; a price move since left 15.1.
      expect(
        sizeGeneralLoan(15.29, true, {
          availableTotal: 500,
          availableToday: 15.1,
        })
      ).toEqual({ loanAmount: 15.1 })
    })

    it('takes the tighter of the two limits', () => {
      expect(
        sizeGeneralLoan(100, true, { availableTotal: 42, availableToday: 60 })
      ).toEqual({ loanAmount: 42 })
    })

    it('never lends more than asked when the limit has grown', () => {
      expect(
        sizeGeneralLoan(15.29, true, {
          availableTotal: 500,
          availableToday: 90,
        })
      ).toEqual({ loanAmount: 15.29 })
    })

    it('fails rather than lend under M$1', () => {
      expect(
        sizeGeneralLoan(15, true, { availableTotal: 0.4, availableToday: 50 })
      ).toEqual({ exceeded: 'total' })
      expect(
        sizeGeneralLoan(15, true, { availableTotal: 50, availableToday: 0.99 })
      ).toEqual({ exceeded: 'daily' })
    })
  })

  it.each([false, true])(
    'fails on empty or non-finite headroom (clampToLimit: %s)',
    (clampToLimit) => {
      expect(
        sizeGeneralLoan(10, clampToLimit, {
          availableTotal: NaN,
          availableToday: 50,
        })
      ).toEqual({ exceeded: 'total' })
      expect(
        sizeGeneralLoan(10, clampToLimit, {
          availableTotal: 50,
          availableToday: 0,
        })
      ).toEqual({ exceeded: 'daily' })
    }
  )

  it.each([false, true])(
    'fails on a non-finite amount (clampToLimit: %s)',
    (clampToLimit) => {
      const headroom = { availableTotal: 700, availableToday: 60 }
      expect(sizeGeneralLoan(Infinity, clampToLimit, headroom)).toEqual({
        exceeded: 'total',
      })
      expect(sizeGeneralLoan(NaN, clampToLimit, headroom)).toEqual({
        exceeded: 'total',
      })
    }
  )

  it('tolerates float error at the limit, but no more', () => {
    const headroom = { availableTotal: 700, availableToday: 60 }
    expect(sizeGeneralLoan(60 + 1e-9, false, headroom)).toEqual({
      loanAmount: 60 + 1e-9,
    })
    expect(sizeGeneralLoan(60 + 1e-6, false, headroom)).toEqual({
      exceeded: 'daily',
    })
  })

  it('lends an amount under M$1 that fits, with or without clampToLimit', () => {
    const headroom = { availableTotal: 0.8, availableToday: 60 }
    expect(sizeGeneralLoan(0.5, false, headroom)).toEqual({ loanAmount: 0.5 })
    expect(sizeGeneralLoan(0.5, true, headroom)).toEqual({ loanAmount: 0.5 })
    // Asked for less than M$1, so the clamp won't go below what was asked.
    expect(
      sizeGeneralLoan(0.5, true, { availableTotal: 0.3, availableToday: 60 })
    ).toEqual({ exceeded: 'total' })
  })

  // The cases below come from PR #4489 (bobalobascrob), which fixed the same
  // bug with an always-on sub-M$1 tolerance instead of the opt-in clamp.

  it('refuses any loan when there is no equity', () => {
    const headroom = getGeneralLoanHeadroom(0, 1, 0, 0)
    expect(sizeGeneralLoan(1, false, headroom)).toEqual({ exceeded: 'total' })
    expect(sizeGeneralLoan(1, true, headroom)).toEqual({ exceeded: 'total' })
  })

  // 0.3 + (0.9 - 0.3) is 0.9000000000000001, so the old
  // `loanTotal + amount <= maxLoan` check refused the room it reported.
  it('accepts the exact total headroom despite float rounding', () => {
    const loanTotal = 0.3
    const { maxLoan, availableTotal } = getGeneralLoanHeadroom(
      0.9,
      1,
      loanTotal,
      0
    )
    expect(loanTotal + availableTotal).toBeGreaterThan(maxLoan)
    const headroom = { availableTotal, availableToday: 50 }
    expect(sizeGeneralLoan(availableTotal, false, headroom)).toEqual({
      loanAmount: availableTotal,
    })
  })

  // Only the slider/input max asks with clampToLimit. Any other request,
  // including a quick-loan button, lends exactly what it names or fails,
  // however small the overshoot.
  it('cuts a sub-M$1 overshoot only when clampToLimit is set', () => {
    const headroom = { availableTotal: 99.4, availableToday: 500 }
    expect(sizeGeneralLoan(100, false, headroom)).toEqual({
      exceeded: 'total',
    })
    expect(sizeGeneralLoan(100, true, headroom)).toEqual({ loanAmount: 99.4 })
  })

  it('cuts an overshoot of M$1 or more when clampToLimit is set', () => {
    // #4489 left this case refused; the modal's max now gets the live room.
    expect(
      sizeGeneralLoan(150, true, { availableTotal: 100, availableToday: 500 })
    ).toEqual({ loanAmount: 100 })
  })

  it('does not clamp a request down to a dust loan', () => {
    expect(
      sizeGeneralLoan(1, true, { availableTotal: 0.01, availableToday: 500 })
    ).toEqual({ exceeded: 'total' })
  })
})

describe('getMidnightPacific', () => {
  const midnight = (iso: string) =>
    getMidnightPacific(new Date(iso)).toISOString()

  it('returns 00:00 PT on ordinary PST and PDT days', () => {
    expect(midnight('2026-12-15T20:00:00Z')).toBe('2026-12-15T08:00:00.000Z')
    expect(midnight('2026-07-01T20:00:00Z')).toBe('2026-07-01T07:00:00.000Z')
  })

  it('starts the fall-back day at 00:00 PDT, never in the future', () => {
    // 2026-11-01: midnight is still PDT (07:00Z); clocks fall back at 09:00Z.
    expect(midnight('2026-11-01T07:30:00Z')).toBe('2026-11-01T07:00:00.000Z')
    expect(midnight('2026-11-01T20:00:00Z')).toBe('2026-11-01T07:00:00.000Z')
    expect(midnight('2026-11-02T07:30:00Z')).toBe('2026-11-01T07:00:00.000Z')
    expect(midnight('2026-11-02T08:30:00Z')).toBe('2026-11-02T08:00:00.000Z')
  })

  it('starts the spring-forward day at 00:00 PST, not the evening before', () => {
    // 2027-03-14: midnight is still PST (08:00Z); clocks spring forward at 10:00Z.
    expect(midnight('2027-03-14T07:30:00Z')).toBe('2027-03-13T08:00:00.000Z')
    expect(midnight('2027-03-14T08:30:00Z')).toBe('2027-03-14T08:00:00.000Z')
    expect(midnight('2027-03-14T20:00:00Z')).toBe('2027-03-14T08:00:00.000Z')
  })

  it('is a past Pacific midnight within the last 25 hours, 2026 to 2028', () => {
    const pacificClock = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    const HOUR = 60 * 60 * 1000
    const instants: number[] = []
    // Every 7h17m over three years (it walks through every hour of the day)...
    for (
      let t = Date.parse('2026-01-01T00:00:00Z');
      t < Date.parse('2029-01-01T00:00:00Z');
      t += 7 * HOUR + 17 * 60 * 1000
    )
      instants.push(t)
    // ...and every 10 minutes for two days around each DST change.
    for (const day of [
      '2026-03-08',
      '2026-11-01',
      '2027-03-14',
      '2027-11-07',
      '2028-03-12',
      '2028-11-05',
    ]) {
      const from = Date.parse(`${day}T00:00:00Z`) - 12 * HOUR
      for (let t = from; t < from + 48 * HOUR; t += 10 * 60 * 1000)
        instants.push(t + 1)
    }
    for (const t of instants) {
      const at = new Date(t)
      const m = getMidnightPacific(at)
      const elapsed = at.getTime() - m.getTime()
      expect(elapsed).toBeGreaterThanOrEqual(0)
      expect(elapsed).toBeLessThan(25 * 60 * 60 * 1000)
      expect(pacificClock.format(m).replace(/^24/, '00')).toBe('00:00')
      // Same Pacific calendar day as `at`.
      expect(
        m.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
      ).toBe(
        at.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
      )
    }
  })
})

describe('canClaimDailyFreeLoan', () => {
  it('allows one claim per Pacific day', () => {
    const now = new Date('2026-12-15T20:00:00Z')
    expect(canClaimDailyFreeLoan(null, now)).toBe(true)
    expect(canClaimDailyFreeLoan(new Date('2026-12-15T07:59:00Z'), now)).toBe(
      true
    )
    expect(canClaimDailyFreeLoan(new Date('2026-12-15T08:01:00Z'), now)).toBe(
      false
    )
  })

  it('counts a claim at exactly 00:00 PT as today', () => {
    const now = new Date('2026-12-15T20:00:00Z')
    expect(
      canClaimDailyFreeLoan(new Date('2026-12-15T08:00:00.000Z'), now)
    ).toBe(false)
    expect(
      canClaimDailyFreeLoan(new Date('2026-12-15T07:59:59.999Z'), now)
    ).toBe(true)
  })

  it('blocks a second claim in the first hour of the fall-back day', () => {
    const now = new Date('2026-11-01T07:40:00Z')
    expect(canClaimDailyFreeLoan(new Date('2026-11-01T07:10:00Z'), now)).toBe(
      false
    )
    expect(canClaimDailyFreeLoan(new Date('2026-11-01T06:50:00Z'), now)).toBe(
      true
    )
  })

  it('allows a claim on the spring-forward day after one late the evening before', () => {
    // 07:30Z on 2027-03-14 is 23:30 PST on the 13th.
    const now = new Date('2027-03-14T20:00:00Z')
    expect(canClaimDailyFreeLoan(new Date('2027-03-14T07:30:00Z'), now)).toBe(
      true
    )
  })
})
