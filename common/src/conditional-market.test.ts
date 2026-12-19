import { Contract } from './contract'
import { getConditionOptions, getConditionStatus } from './conditional-market'

const binary = {
  id: 'source',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  isResolved: false,
} as Contract

describe('conditional markets', () => {
  it('waits for the binary source and checks the exact outcome, including N/A', () => {
    const condition = { contractId: binary.id, outcome: 'YES' }
    expect(getConditionOptions(binary).map((o) => o.outcome)).toEqual([
      'YES',
      'NO',
    ])
    expect(getConditionStatus(binary, condition)).toBe('pending')
    expect(
      getConditionStatus(
        { ...binary, isResolved: true, resolution: 'YES' },
        condition
      )
    ).toBe('met')
    for (const resolution of ['NO', 'MKT', 'CANCEL'])
      expect(
        getConditionStatus(
          { ...binary, isResolved: true, resolution },
          condition
        )
      ).toBe('failed')
    expect(
      getConditionStatus(
        { ...binary, isResolved: false, resolution: undefined },
        condition
      )
    ).toBe('pending')
  })

  it('requires the selected linked answer to receive a full resolution', () => {
    const market = {
      ...binary,
      mechanism: 'cpmm-multi-2',
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne: true,
      isResolved: true,
      answers: [
        { id: 'a', text: 'A' },
        { id: 'b', text: 'B' },
      ],
    } as unknown as Contract
    const condition = { contractId: market.id, outcome: 'a' }
    expect(
      getConditionStatus(
        { ...market, resolutions: { a: 100 } } as Contract,
        condition
      )
    ).toBe('met')
    expect(
      getConditionStatus(
        { ...market, resolutions: { a: 50, b: 50 } } as Contract,
        condition
      )
    ).toBe('failed')
  })

  it('evaluates independent answers before the whole market resolves', () => {
    const market = {
      ...binary,
      mechanism: 'cpmm-multi-2',
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne: false,
      answers: [
        { id: 'a', text: 'A', resolution: 'NO', resolutionTime: 1 },
        { id: 'b', text: 'B' },
      ],
    } as unknown as Contract
    expect(
      getConditionStatus(market, {
        contractId: market.id,
        answerId: 'a',
        outcome: 'NO',
      })
    ).toBe('met')
    expect(
      getConditionStatus(market, {
        contractId: market.id,
        answerId: 'a',
        outcome: 'YES',
      })
    ).toBe('failed')
    expect(
      getConditionStatus(market, {
        contractId: market.id,
        answerId: 'b',
        outcome: 'NO',
      })
    ).toBe('pending')
  })
})
