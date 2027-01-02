import {
  createMarketProps,
  toFullMarket,
  updateMarketProps,
} from 'common/api/market-types'
import { CPMMMultiContract } from 'common/contract'
import { getNewContract } from 'common/new-contract'
import { API } from 'common/api/schema'
import {
  answerNeedsApproval,
  PENDING_ANSWER_HOLD_MS,
} from 'common/pending-answer'
import { User } from 'common/user'
import { DAY_MS } from 'common/util/time'

describe('answerNeedsApproval', () => {
  const market = { creatorId: 'creator', addAnswersMode: 'ANYONE' as const }

  it("holds everyone's answers but the creator's, where the creator reviews them", () => {
    const reviewed = { ...market, answersNeedApproval: true }
    expect(answerNeedsApproval(reviewed, 'someone')).toBe(true)
    expect(answerNeedsApproval(reviewed, 'creator')).toBe(false)
    // Signed out: what they'd be told about adding one.
    expect(answerNeedsApproval(reviewed, undefined)).toBe(true)
  })

  it('holds nothing where the creator has not asked to review answers', () => {
    expect(answerNeedsApproval(market, 'someone')).toBe(false)
    expect(
      answerNeedsApproval({ ...market, answersNeedApproval: false }, 'someone')
    ).toBe(false)
  })

  it('holds nothing where not everyone can add answers', () => {
    // A setting left over from when they could doesn't take effect.
    for (const addAnswersMode of ['ONLY_CREATOR', 'DISABLED'] as const)
      expect(
        answerNeedsApproval(
          { ...market, addAnswersMode, answersNeedApproval: true },
          'someone'
        )
      ).toBe(false)
    expect(
      answerNeedsApproval(
        { creatorId: 'creator', answersNeedApproval: true },
        'someone'
      )
    ).toBe(false)
  })
})

describe('submitting an answer for approval', () => {
  const parse = (text: string, expectedCost = 25) =>
    API['market/:contractId/suggest-answer'].props.safeParse({
      contractId: 'c',
      text,
      expectedCost,
    })

  it('trims before checking the length', () => {
    expect(parse('  \t\n').success).toBe(false)
    expect(parse('x'.repeat(241)).success).toBe(false)
    expect(parse('  cherry  ')).toMatchObject({
      success: true,
      data: { text: 'cherry' },
    })
  })

  it('requires a positive finite quote and holds for seven days', () => {
    for (const cost of [0, -1, NaN, Infinity])
      expect(parse('Pear', cost).success).toBe(false)
    expect(PENDING_ANSWER_HOLD_MS).toBe(7 * DAY_MS)
  })
})

describe('creating a market that reviews new answers', () => {
  const market = {
    question: 'Which fruit?',
    liquidityTier: 100,
    outcomeType: 'MULTIPLE_CHOICE',
    answers: ['Apple', 'Banana'],
    addAnswersMode: 'ANYONE',
  }
  const parse = (fields: object) =>
    createMarketProps.safeParse({ ...market, ...fields })

  it('accepts the review setting', () => {
    expect(parse({}).success).toBe(true)
    expect(parse({ answersNeedApproval: true }).success).toBe(true)
  })

  const newContract = (fields: object) =>
    getNewContract({
      id: 'contract',
      slug: 'contract',
      creator: { id: 'creator', name: 'C', username: 'c' } as User,
      question: 'Which fruit?',
      outcomeType: 'MULTIPLE_CHOICE',
      description: '',
      initialProb: 50,
      ante: 1000,
      closeTime: undefined,
      visibility: 'public',
      isTwitchContract: undefined,
      token: 'MANA',
      min: 0,
      max: 0,
      isLogScale: false,
      answers: ['Apple', 'Banana'],
      addAnswersMode: 'ANYONE',
      shouldAnswersSumToOne: true,
      unit: undefined,
      midpoints: undefined,
      timezone: undefined,
      voterVisibility: undefined,
      pollType: undefined,
      maxSelections: undefined,
      ...fields,
    }) as CPMMMultiContract

  it('keeps the setting on the market, and shows it in the API', () => {
    const contract = newContract({
      answersNeedApproval: true,
    })
    expect(contract).toMatchObject({
      addAnswersMode: 'ANYONE',
      answersNeedApproval: true,
    })
    expect(toFullMarket(contract)).toMatchObject({
      answersNeedApproval: true,
    })
  })

  it('leaves it off a market that never asked for it', () => {
    for (const contract of [
      newContract({}),
      newContract({ answersNeedApproval: false }),
    ]) {
      expect(contract).not.toHaveProperty('answersNeedApproval')
      expect(toFullMarket(contract)).not.toHaveProperty('answersNeedApproval')
    }
  })

  it('drops it where not everyone can add answers', () => {
    for (const addAnswersMode of ['ONLY_CREATOR', 'DISABLED']) {
      const contract = newContract({
        addAnswersMode,
        answersNeedApproval: true,
      })
      expect(contract.addAnswersMode).toBe(addAnswersMode)
      expect(contract).not.toHaveProperty('answersNeedApproval')
    }
  })
})

describe('changing whether a market reviews new answers', () => {
  const parse = (fields: object) =>
    updateMarketProps.safeParse({ contractId: 'c1', ...fields })

  it('accepts only boolean values', () => {
    expect(parse({ answersNeedApproval: true }).success).toBe(true)
    expect(parse({ answersNeedApproval: false }).success).toBe(true)
    expect(parse({ answersNeedApproval: 'yes' }).success).toBe(false)
  })
})
