import {
  createMarketProps,
  toFullMarket,
  updateMarketProps,
} from 'common/api/market-types'
import { CPMMMultiContract } from 'common/contract'
import { getNewContract } from 'common/new-contract'
import {
  ANSWER_AUTO_APPROVE_OPTIONS,
  MAX_ANSWER_AUTO_APPROVE_MS,
  MIN_ANSWER_AUTO_APPROVE_MS,
  answerNeedsApproval,
  formatAnswerAutoApproveWait,
} from 'common/pending-answer'
import { User } from 'common/user'
import { DAY_MS, HOUR_MS } from 'common/util/time'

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

describe('the wait before answers are approved automatically', () => {
  it('offers only waits the API accepts', () => {
    for (const { ms } of ANSWER_AUTO_APPROVE_OPTIONS) {
      expect(ms).toBeGreaterThanOrEqual(MIN_ANSWER_AUTO_APPROVE_MS)
      expect(ms).toBeLessThanOrEqual(MAX_ANSWER_AUTO_APPROVE_MS)
    }
  })

  it('is named as its option, or to the nearest hour or day', () => {
    expect(formatAnswerAutoApproveWait(HOUR_MS)).toBe('1 hour')
    expect(formatAnswerAutoApproveWait(DAY_MS)).toBe('1 day')
    expect(formatAnswerAutoApproveWait(7 * DAY_MS)).toBe('1 week')
    // Set through the API.
    expect(formatAnswerAutoApproveWait(2 * HOUR_MS)).toBe('2 hours')
    expect(formatAnswerAutoApproveWait(36 * HOUR_MS)).toBe('36 hours')
    expect(formatAnswerAutoApproveWait(10 * DAY_MS)).toBe('10 days')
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

  it('accepts the setting, with or without a wait', () => {
    expect(parse({}).success).toBe(true)
    expect(parse({ answersNeedApproval: true }).success).toBe(true)
    const withWait = parse({
      answersNeedApproval: true,
      answerAutoApproveMs: DAY_MS,
    })
    expect(withWait.success && withWait.data).toMatchObject({
      answersNeedApproval: true,
      answerAutoApproveMs: DAY_MS,
    })
  })

  it('refuses a wait shorter than an hour, longer than 30 days, or not whole', () => {
    for (const answerAutoApproveMs of [
      0,
      HOUR_MS - 1,
      30 * DAY_MS + 1,
      HOUR_MS + 0.5,
    ])
      expect(
        parse({ answersNeedApproval: true, answerAutoApproveMs }).success
      ).toBe(false)
    for (const answerAutoApproveMs of [HOUR_MS, 30 * DAY_MS])
      expect(
        parse({ answersNeedApproval: true, answerAutoApproveMs }).success
      ).toBe(true)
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
    } as any) as CPMMMultiContract

  it('keeps the setting on the market, and shows it in the API', () => {
    const contract = newContract({
      answersNeedApproval: true,
      answerAutoApproveMs: DAY_MS,
    })
    expect(contract).toMatchObject({
      addAnswersMode: 'ANYONE',
      answersNeedApproval: true,
      answerAutoApproveMs: DAY_MS,
    })
    expect(toFullMarket(contract)).toMatchObject({
      answersNeedApproval: true,
      answerAutoApproveMs: DAY_MS,
    })

    const noWait = newContract({ answersNeedApproval: true })
    expect(noWait.answersNeedApproval).toBe(true)
    expect(noWait).not.toHaveProperty('answerAutoApproveMs')
  })

  it('leaves it off a market that never asked for it', () => {
    for (const contract of [
      newContract({}),
      newContract({ answersNeedApproval: false, answerAutoApproveMs: DAY_MS }),
    ]) {
      expect(contract).not.toHaveProperty('answersNeedApproval')
      expect(contract).not.toHaveProperty('answerAutoApproveMs')
      expect(toFullMarket(contract)).not.toHaveProperty('answersNeedApproval')
    }
  })

  it('drops it where not everyone can add answers', () => {
    for (const addAnswersMode of ['ONLY_CREATOR', 'DISABLED']) {
      const contract = newContract({
        addAnswersMode,
        answersNeedApproval: true,
        answerAutoApproveMs: DAY_MS,
      })
      expect(contract.addAnswersMode).toBe(addAnswersMode)
      expect(contract).not.toHaveProperty('answersNeedApproval')
      expect(contract).not.toHaveProperty('answerAutoApproveMs')
    }
  })
})

describe('changing whether a market reviews new answers', () => {
  const parse = (fields: object) =>
    updateMarketProps.safeParse({ contractId: 'c1', ...fields })

  it('takes the setting, a wait, or null for no wait', () => {
    expect(parse({ answersNeedApproval: true }).success).toBe(true)
    expect(parse({ answersNeedApproval: false }).success).toBe(true)
    expect(parse({ answerAutoApproveMs: 6 * HOUR_MS }).success).toBe(true)
    expect(parse({ answerAutoApproveMs: null }).success).toBe(true)
    expect(parse({ answerAutoApproveMs: 1000 }).success).toBe(false)
    expect(parse({ answersNeedApproval: 'yes' }).success).toBe(false)
  })
})
