import { enqueueSportsResolutionNotice } from './sports-resolution-notices'
jest.mock('./sports-resolution-notices', () => ({
  enqueueSportsResolutionNotice: jest.fn(),
  deliverSportsResolutionNotices: jest.fn(),
}))
import type { CPMMMultiContract } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import type { User } from 'common/user'
import {
  applySportsCorrection,
  correctionText,
  internalSportsCorrection,
} from 'api/internal-sports-correction'
import { unresolveInTransaction } from 'api/unresolve'
import { createCommentOnContractInternal } from 'api/create-comment'
import { resolveMarketHelper } from '../resolve-market-helpers'
import { getContract } from '../utils'
import type {
  SupabaseDirectClient,
  SupabaseTransaction,
} from '../supabase/init'
import { runTxnOutsideBetQueue } from '../txn/run-txn'

jest.mock('api/unresolve', () => ({ unresolveInTransaction: jest.fn() }))
jest.mock('api/create-comment', () => ({
  createCommentOnContractInternal: jest.fn(),
}))
jest.mock('../odds-markets', () => ({ sportsCreator: jest.fn() }))
jest.mock('../resolve-market-helpers', () => ({
  resolveMarketHelper: jest.fn(),
}))
jest.mock('../utils', () => ({ getContract: jest.fn(), log: jest.fn() }))
jest.mock('../txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))

const creator = { id: MANIFOLD_SPORTS_USER_IDS[0] } as User
const first = Date.parse('2026-11-21T20:46:05.674Z')
const when = first + 36 * 60 * 60 * 1000
const id = 'recorded-game'
const facts = {
  sportsProvider: 'bdl',
  sportsLeagueKey: 'nba',
  sportsMarketType: 'moneyline',
  sportsStartKnown: true,
  sportsCompetitionId: 'nba-regular-2026-27',
  sportsEventId: 'bdl:nba:21718156',
  sportsStartTimestamp: '2026-11-21T18:00:00.000Z',
  sportsHomeTeam: 'Philadelphia 76ers',
  sportsAwayTeam: 'Milwaukee Bucks',
  sportsHomeTeamId: '23',
  sportsAwayTeamId: '17',
  sportsHomeScore: 132,
  sportsAwayScore: 129,
  sportsLiveStatus: 'FINISHED',
  sportsLiveUpdatedTime: first - 1,
}
const corrected = {
  ...facts,
  sportsHomeScore: 129,
  sportsAwayScore: 132,
  sportsLiveUpdatedTime: when,
}
const away = {
  id: 'away',
  index: 0,
  text: facts.sportsAwayTeam,
  contractId: id,
}
const home = {
  id: 'home',
  index: 1,
  text: facts.sportsHomeTeam,
  contractId: id,
}
const original = {
  ...facts,
  id,
  creatorId: creator.id,
  token: 'MANA',
  visibility: 'public',
  closeTime: first - 1000,
  mechanism: 'cpmm-multi-2',
  outcomeType: 'MULTIPLE_CHOICE',
  shouldAnswersSumToOne: true,
  addAnswersMode: 'DISABLED',
  answers: [away, home],
  sportsEntrantIds: [17, 23],
  sportsFundedAnswerIds: ['away', 'home'],
  sportsFinalObservation: facts,
  sportsCorrectionObservation: corrected,
  sportsFirstResolutionTime: first,
  isResolved: true,
  resolution: 'home',
  resolutionTime: first,
}
type TestState = {
  market: Record<string, unknown>
  undos: number
  payouts: string[]
  comments: string[]
  bonusRestored: number
  debits: {
    id: string
    pendingId?: string
    undone: boolean
    restored: boolean
    resolutionTime: number
  }[]
}
let lastPaidSnapshot: typeof original | undefined
let data: TestState
let nextFailure:
  | 'resolve'
  | 'comment'
  | 'after-payout'
  | 'after-comment-insert'
  | undefined
let concurrentRead: Record<string, unknown> | undefined
const market = () =>
  structuredClone(data.market) as unknown as CPMMMultiContract
const tx = {
  oneOrNone: jest.fn(async (q: string) =>
    q.includes('select u.data')
      ? lastPaidSnapshot
        ? { data: lastPaidSnapshot }
        : null
      : q.includes('first from contracts c')
      ? { first }
      : { id }
  ),
  manyOrNone: jest.fn(
    async (
      _query: string,
      [_, key, , pendingId]: [string, string | null, string, string | null]
    ) =>
      data.debits
        .filter(
          (d) =>
            !d.restored &&
            ((key !== null &&
              key === 'resolution:market:' + d.resolutionTime) ||
              (pendingId !== null && d.pendingId === pendingId && d.undone))
        )
        .map(({ id }) => ({ id, bank: 'bank', amount: 5 }))
  ),
  none: jest.fn(async (q: string, values: unknown[]) => {
    if (q.includes('jsonb_build_object')) {
      data.market.sportsPendingCorrection = values[1]
      data.market.sportsFirstResolutionTime = values[2]
      data.market.closeTime = values[3]
    } else {
      for (const key of values[1] as string[]) delete data.market[key]
      Object.assign(data.market, values[2])
      if (nextFailure === 'after-comment-insert') throw Error('commit failed')
    }
  }),
}
const pg = {
  tx: async <T>(work: (t: SupabaseTransaction) => Promise<T>) => {
    const snapshot = structuredClone(data)
    try {
      return await work(tx as unknown as SupabaseTransaction)
    } catch (e) {
      data = snapshot
      throw e
    }
  },
} as unknown as SupabaseDirectClient
const run = () => applySportsCorrection(pg, id, creator)
const priorFlag = process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
beforeEach(() => {
  jest.clearAllMocks()
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
  jest.spyOn(Date, 'now').mockReturnValue(when + 1)
  data = {
    market: structuredClone(original),
    undos: 0,
    payouts: [],
    comments: [],
    bonusRestored: 0,
    debits: [],
  }
  nextFailure = undefined
  concurrentRead = undefined
  lastPaidSnapshot = undefined
  jest.mocked(getContract).mockImplementation(async () => market())
  jest.mocked(unresolveInTransaction).mockImplementation(async () => {
    const debit = data.debits.find(
      (d) => !d.undone && d.resolutionTime === data.market.resolutionTime
    )
    if (debit) debit.undone = true
    data.undos++
    Object.assign(data.market, { isResolved: false, closeTime: Date.now() })
    delete data.market.resolutionTime
    delete data.market.resolution
    return {} as Awaited<ReturnType<typeof unresolveInTransaction>>
  })
  jest
    .mocked(resolveMarketHelper)
    .mockImplementation(async (_c, _u, _creator, params, _state, guard) => {
      if (nextFailure === 'resolve') throw Error('before payout')
      if (concurrentRead)
        data.market.sportsCorrectionObservation = concurrentRead
      await guard!(market(), tx as unknown as SupabaseTransaction)
      data.payouts.push(params.outcome)
      if (params.outcome === 'CANCEL')
        data.debits.push({
          id: 'debit-' + data.payouts.length,
          resolutionTime: Date.now(),
          pendingId: (
            data.market.sportsPendingCorrection as { commentId: string }
          ).commentId,
          undone: false,
          restored: false,
        })
      Object.assign(data.market, {
        isResolved: true,
        resolutionTime: Date.now(),
        resolution: params.outcome,
      })
      if (nextFailure === 'after-payout')
        throw Error('payout committed, notification failed')
      return {} as Awaited<ReturnType<typeof resolveMarketHelper>>
    })
  jest
    .mocked(createCommentOnContractInternal)
    .mockImplementation(async (cid, actor, opts, db) => {
      expect(cid).toBe(id)
      expect(actor.uid).toBe(creator.id)
      expect(db).toBe(tx)
      if (nextFailure === 'comment') throw Error('comment unavailable')
      expect(data.market.isResolved).toBe(true)
      expect(opts.id).toBeTruthy()
      const content = opts.content?.content?.[0].content?.[0].text
      data.comments.push(content ?? '')
      return {
        continue: jest.fn(),
        result: {},
        announce: jest.fn(),
      } as unknown as Awaited<
        ReturnType<typeof createCommentOnContractInternal>
      >
    })
  jest.mocked(runTxnOutsideBetQueue).mockImplementation(async (_tx, args) => {
    const debit = data.debits.find(
      (d) =>
        args.category === 'RESTORE_UNIQUE_BETTOR_BONUS' &&
        d.id === args.data?.revertsTxnId
    )
    expect(debit).toBeDefined()
    expect(debit!.restored).toBe(false)
    debit!.restored = true
    data.bonusRestored += args.amount
    return {} as Awaited<ReturnType<typeof runTxnOutsideBetQueue>>
  })
})
afterEach(() => {
  jest.restoreAllMocks()
  if (priorFlag === undefined) delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
  else process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = priorFlag
})

it.each([
  'resolve',
  'after-payout',
  'comment',
  'after-comment-insert',
] as const)(
  'resumes the native correction after %s without another clawback, payout or comment',
  async (failure) => {
    nextFailure = failure
    await expect(run()).rejects.toThrow()
    expect(data.comments).toHaveLength(0)
    expect(data.market.closeTime).toBe(original.closeTime)
    expect(data.market.sportsPendingCorrection).toBeTruthy()
    nextFailure = undefined
    await run()
    await run()
    expect(data.undos).toBe(1)
    expect(data.payouts).toEqual(['away'])
    expect(data.comments).toEqual([
      'Correction: the original result was misrecorded and has been corrected. Philadelphia 76ers was recorded as the winner (132–129); the official result is Milwaukee Bucks (132–129). This market has been re-resolved to Milwaukee Bucks.',
    ])
    expect(data.market.sportsPendingCorrection).toBeUndefined()
    expect(data.market.sportsFinalObservation).toEqual(corrected)
  }
)

it('advances a score-only change without a financial operation or comment', async () => {
  data.market.sportsCorrectionObservation = {
    ...facts,
    sportsHomeScore: 134,
    sportsLiveUpdatedTime: when,
  }
  await run()
  expect(data.market.sportsHomeScore).toBe(134)
  expect(data.undos).toBe(0)
  expect(data.comments).toHaveLength(0)
})
it('finishes a frozen result then processes a newer observation, including a winner returning', async () => {
  concurrentRead = { ...facts, sportsLiveUpdatedTime: when + 1 }
  await run()
  expect(data.market.sportsCorrectionObservation).toEqual(concurrentRead)
  concurrentRead = undefined
  await run()
  await run()
  expect(data.undos).toBe(2)
  expect(data.payouts).toEqual(['away', 'home'])
  expect(data.comments).toHaveLength(2)
})
it('withdraws the prior result to N/A, then restores its creator bonus on reinstatement', async () => {
  data.market.sportsCorrectionObservation = {
    ...corrected,
    sportsLiveStatus: 'CANCELLED',
    sportsHomeScore: null,
    sportsAwayScore: null,
  }
  await run()
  expect(data.payouts).toEqual(['CANCEL'])
  expect(data.comments[0]).toContain(
    "The match didn't produce a result, so this market now resolves N/A."
  )
  data.market.sportsCorrectionObservation = corrected
  await run()
  await run()
  expect(data.payouts).toEqual(['CANCEL', 'away'])
  expect(data.bonusRestored).toBe(5)
})
it('restores each withdrawn N/A debit once across an interrupted comment and a moderator undo', async () => {
  data.market.sportsCorrectionObservation = {
    ...corrected,
    sportsLiveStatus: 'CANCELLED',
    sportsHomeScore: null,
    sportsAwayScore: null,
  }
  nextFailure = 'comment'
  await expect(run()).rejects.toThrow('comment unavailable')
  expect(data.debits).toHaveLength(1)
  await unresolveInTransaction(
    tx as unknown as SupabaseTransaction,
    id,
    undefined,
    creator.id
  )
  jest.spyOn(Date, 'now').mockReturnValue(when + 2)
  data.market.sportsCorrectionObservation = {
    ...corrected,
    sportsLiveUpdatedTime: when + 2,
  }

  // Recover the native undo, then lose the worker before it can replay the payout.
  nextFailure = 'resolve'
  await expect(run()).rejects.toThrow('before payout')
  expect(data.bonusRestored).toBe(5)
  expect(data.comments).toHaveLength(0)
  nextFailure = undefined
  await run()
  await run()
  await run()
  expect(data.market.resolution).toBe('away')
  expect(data.comments).toHaveLength(2)
  expect(data.debits.map((d) => d.restored)).toEqual([true, true])
  expect(data.bonusRestored).toBe(10)
})
it('does not extend the observation window from a later native resolution', async () => {
  const late = first + 72 * 60 * 60 * 1000 + 1
  jest.spyOn(Date, 'now').mockReturnValue(late)
  Object.assign(data.market, {
    resolutionTime: when,
    sportsCorrectionObservation: { ...corrected, sportsLiveUpdatedTime: late },
  })
  await run()
  expect(data.undos).toBe(0)
})
it('keeps the payout pending if the master switch is off', async () => {
  nextFailure = 'resolve'
  await expect(run()).rejects.toThrow()
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
  nextFailure = undefined
  await run()
  expect(data.payouts).toHaveLength(0)
  expect(data.comments).toHaveLength(0)
})
it('rejects a non-service caller without looking up a market', async () => {
  const secret = process.env.API_SECRET
  process.env.API_SECRET = 'test-only'
  try {
    const apply = internalSportsCorrection as (
      props: Parameters<typeof internalSportsCorrection>[0]
    ) => Promise<unknown>
    await expect(
      apply({ apiSecret: 'wrong', contractId: id })
    ).rejects.toMatchObject({ code: 403 })
    expect(getContract).not.toHaveBeenCalled()
  } finally {
    if (secret === undefined) delete process.env.API_SECRET
    else process.env.API_SECRET = secret
  }
})
it('omits unavailable scores from correction copy', () => {
  expect(
    correctionText({ outcome: 'a', name: 'A' }, { outcome: 'b', name: 'B' })
  ).toContain('A was recorded as the winner; the official result is B.')
})

it('reconciles a moderator payout during the crash gap from the actual result', async () => {
  nextFailure = 'resolve'
  await expect(run()).rejects.toThrow()
  Object.assign(data.market, {
    isResolved: true,
    resolution: 'CANCEL',
    resolutionTime: when,
  })
  nextFailure = undefined
  await run()
  expect(data.undos).toBe(2)
  expect(data.payouts).toEqual(['away'])
  expect(data.comments).toHaveLength(1)
  expect(data.comments[0]).toContain('recorded as having no result')
  expect(enqueueSportsResolutionNotice).toHaveBeenCalledTimes(1)
  await run()
  expect(enqueueSportsResolutionNotice).toHaveBeenCalledTimes(1)
})

it.each([
  ['away', true],
  ['home', false],
] as const)(
  'continues an earlier native moderator undo with the recorded %s answer',
  async (answer, changed) => {
    lastPaidSnapshot = structuredClone(original)
    Object.assign(data.market, {
      isResolved: false,
      closeTime: when - 100,
      lastUpdatedTime: when - 100,
      sportsCorrectionObservation: changed
        ? corrected
        : { ...facts, sportsLiveUpdatedTime: when },
    })
    delete data.market.resolution
    delete data.market.resolutionTime
    await run()
    expect(data.payouts).toEqual([answer])
    expect(data.undos).toBe(0)
    expect(data.comments).toHaveLength(changed ? 1 : 0)
    expect(data.market.closeTime).toBe(original.closeTime)
    await run()
    expect(enqueueSportsResolutionNotice).toHaveBeenCalledTimes(1)
  }
)
it('requires a fresh post-undo canonical read and the same funded payout', async () => {
  lastPaidSnapshot = structuredClone(original)
  Object.assign(data.market, {
    isResolved: false,
    resolution: undefined,
    resolutionTime: undefined,
    lastUpdatedTime: when + 1,
  })
  await run()
  expect(data.payouts).toHaveLength(0)
  lastPaidSnapshot.sportsFundedAnswerIds = ['new', 'home']
  data.market.lastUpdatedTime = when - 100
  await run()
  expect(data.payouts).toHaveLength(0)
})
