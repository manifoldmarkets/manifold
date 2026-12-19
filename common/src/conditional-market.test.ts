import { BinaryContract, Contract } from './contract'
import { getConditionOptions, getConditionStatus } from './conditional-market'

const binary = {
  id: 'source',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  isResolved: false,
} as BinaryContract

describe('conditional markets', () => {
  it('waits for the binary source and checks the exact outcome, including N/A', () => {
    const condition = { contractId: binary.id, outcome: 'YES' }
    expect(getConditionOptions(binary).map((o) => o.outcome)).toEqual([
      'YES',
      'NO',
      'CANCEL',
    ])
    expect(getConditionStatus(binary, condition)).toBe('pending')
    expect(
      getConditionStatus(
        { ...binary, isResolved: true, resolution: 'YES' },
        condition
      )
    ).toBe('met')
    for (const resolution of ['NO', 'MKT', 'CANCEL'] as const)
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

  it('allows N/A to be the required source outcome', () => {
    const condition = { contractId: binary.id, outcome: 'CANCEL' }
    expect(getConditionStatus(binary, condition)).toBe('pending')
    expect(
      getConditionStatus(
        { ...binary, isResolved: true, resolution: 'CANCEL' },
        condition
      )
    ).toBe('met')
    expect(
      getConditionStatus(
        { ...binary, isResolved: true, resolution: 'YES' },
        condition
      )
    ).toBe('failed')
    expect(
      getConditionStatus(
        { ...binary, isResolved: true, resolution: 'CANCEL', deleted: true },
        condition
      )
    ).toBe('met')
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
    expect(getConditionOptions(market)).toContainEqual({
      outcome: 'CANCEL',
      label: 'N/A',
      answerId: undefined,
    })
    expect(
      getConditionStatus(
        { ...market, resolution: 'CANCEL' },
        { contractId: market.id, outcome: 'CANCEL' }
      )
    ).toBe('met')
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

  it.each(['NUMBER', 'MULTI_NUMERIC', 'DATE'] as const)(
    'offers the actual answer ranges of a linked %s market',
    (outcomeType) => {
      const market = {
        ...binary,
        mechanism: 'cpmm-multi-2',
        outcomeType,
        shouldAnswersSumToOne: true,
        answers: [
          { id: 'a', text: 'First range' },
          { id: 'b', text: 'Second range' },
        ],
      } as unknown as Contract
      const condition = { contractId: market.id, outcome: 'b' }
      expect(getConditionOptions(market)).toContainEqual({
        outcome: 'b',
        label: 'Second range',
        answerId: undefined,
      })
      expect(getConditionStatus(market, condition)).toBe('pending')
      expect(
        getConditionStatus(
          {
            ...market,
            isResolved: true,
            resolution: 'b',
            resolutions: { b: 100 },
          } as Contract,
          condition
        )
      ).toBe('met')
      expect(
        getConditionStatus(
          {
            ...market,
            isResolved: true,
            resolution: 'a',
            resolutions: { a: 100 },
          } as Contract,
          condition
        )
      ).toBe('failed')
    }
  )

  it.each(['MULTIPLE_CHOICE', 'MULTI_NUMERIC', 'DATE'] as const)(
    'offers separate YES, NO and N/A conditions for each independent %s answer',
    (outcomeType) => {
      const market = {
        ...binary,
        mechanism: 'cpmm-multi-2',
        outcomeType,
        shouldAnswersSumToOne: false,
        answers: [
          { id: 'a', text: 'First answer' },
          { id: 'b', text: 'Second answer' },
        ],
      } as unknown as Contract
      expect(
        getConditionOptions(market)
          .filter((option) => option.answerId === 'b')
          .map((option) => option.outcome)
      ).toEqual(['YES', 'NO', 'CANCEL'])
      const condition = { contractId: market.id, answerId: 'b', outcome: 'NO' }
      expect(getConditionStatus(market, condition)).toBe('pending')
      const resolved = {
        ...market,
        answers: [
          { id: 'a', text: 'First answer' },
          {
            id: 'b',
            text: 'Second answer',
            resolution: 'NO',
            resolutionTime: 1,
          },
        ],
      } as unknown as Contract
      expect(getConditionStatus(resolved, condition)).toBe('met')
      expect(
        getConditionStatus(resolved, { ...condition, outcome: 'YES' })
      ).toBe('failed')
      expect(getConditionStatus(market, condition)).toBe('pending')
    }
  )

  it('evaluates independent answers before the whole market resolves', () => {
    const market = {
      ...binary,
      mechanism: 'cpmm-multi-2',
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne: false,
      answers: [
        { id: 'a', text: 'A', resolution: 'NO', resolutionTime: 1 },
        { id: 'b', text: 'B' },
        { id: 'c', text: 'C', resolution: 'CANCEL', resolutionTime: 1 },
      ],
    } as unknown as Contract
    expect(
      getConditionStatus(market, {
        contractId: market.id,
        answerId: 'c',
        outcome: 'CANCEL',
      })
    ).toBe('met')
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
