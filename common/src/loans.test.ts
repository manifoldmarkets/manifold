import {
  canTakeLoans,
  clampLoanToLimit,
  filterLoanEquityMetrics,
  isUserEligibleForGeneralLoan,
  LOAN_LIMIT_TOLERANCE,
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

describe('clampLoanToLimit', () => {
  it('leaves a request within the limit alone', () => {
    expect(clampLoanToLimit(100, 100)).toBe(100)
    expect(clampLoanToLimit(99.5, 100)).toBe(99.5)
  })

  // The modal offers a max it computed from an earlier read of the limits;
  // equity moving between that read and the request can put an honest
  // "borrow the max" a fraction of a mana over the live limit.
  it('clamps an overshoot of under a mana down to the limit', () => {
    expect(clampLoanToLimit(100, 99.4)).toBe(99.4)
    expect(clampLoanToLimit(100.99, 100)).toBe(100)
  })

  it('does not clamp an overshoot of a mana or more', () => {
    expect(clampLoanToLimit(100 + LOAN_LIMIT_TOLERANCE, 100)).toBe(
      100 + LOAN_LIMIT_TOLERANCE
    )
    expect(clampLoanToLimit(150, 100)).toBe(150)
  })

  it('never clamps to a limit that is already used up', () => {
    expect(clampLoanToLimit(0.5, 0)).toBe(0.5)
    expect(clampLoanToLimit(0.5, -3)).toBe(0.5)
  })
})

describe('isUserEligibleForGeneralLoan', () => {
  const portfolio = (loanTotal: number) =>
    ({ loanTotal } as Parameters<typeof isUserEligibleForGeneralLoan>[0])

  it('allows up to the room under the cap and refuses more', () => {
    expect(isUserEligibleForGeneralLoan(portfolio(40), 100, 60)).toBe(true)
    expect(isUserEligibleForGeneralLoan(portfolio(40), 100, 60.01)).toBe(false)
    expect(isUserEligibleForGeneralLoan(portfolio(40), 100, 160, 2)).toBe(true)
  })

  it('refuses when there is no equity', () => {
    expect(isUserEligibleForGeneralLoan(portfolio(0), 0, 1)).toBe(false)
  })

  // 0.3 + (0.9 - 0.3) is 0.9000000000000001 in floating point, so adding the
  // clamped amount back to the current loan would refuse it.
  it('accepts an amount clamped to exactly the room left', () => {
    const equity = 0.9
    const loanTotal = 0.3
    const room = equity - loanTotal
    expect(loanTotal + room).toBeGreaterThan(equity)
    const granted = clampLoanToLimit(room + 0.5, room)
    expect(granted).toBe(room)
    expect(
      isUserEligibleForGeneralLoan(portfolio(loanTotal), equity, granted)
    ).toBe(true)
  })
})
