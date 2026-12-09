import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import type { User } from 'common/user'
import type { Contract } from 'common/contract'
import type {
  SupabaseDirectClient,
  SupabaseTransaction,
} from '../supabase/init'
import { createSportsContract } from '../sports-markets'
import { findLockedSportsMarket } from '../sports-market-dedupe'
import {
  inspectBdlCreationBudget,
  requireBdlCreationBudget,
} from './creation-budget'
import { readLeagueAutomation } from './league-automation'
import { existingMajorGroups, getMajorSettings } from './major-settings'
import { fundEntrantOffer } from './fund-entrant-offer'
import type { EntrantOffer } from './entrant-markets'
jest.mock('../sports-markets', () => ({
  createSportsContract: jest.fn(),
  SportsGameStartedError: class extends Error {},
  SportsMarketAlreadyExistsError: class extends Error {
    constructor(readonly contractId: string) {
      super(`market ${contractId} already exists`)
    }
  },
}))
jest.mock('../sports-market-dedupe', () => ({
  findLockedSportsMarket: jest.fn(),
}))
jest.mock('./creation-budget', () => ({
  requireBdlCreationBudget: jest.fn(),
  inspectBdlCreationBudget: jest.fn(),
  BdlCreationBudgetError: class extends Error {
    constructor(readonly status: { reason: string }) {
      super('BDL creation budget: ' + status.reason)
    }
  },
}))
jest.mock('./major-settings', () => ({
  existingMajorGroups: jest.fn(),
  getMajorSettings: jest.fn(),
}))
jest.mock('./league-automation', () => ({ readLeagueAutomation: jest.fn() }))
jest.mock('../tiptap', () => ({
  anythingToRichText: jest.fn(() => ({ type: 'doc' })),
}))
const clock = () => Date.parse('2026-11-21T13:00:00Z')
const creator = { id: MANIFOLD_SPORTS_USER_IDS[0] } as User
const conn = { oneOrNone: jest.fn() } as unknown as SupabaseTransaction
const offer: EntrantOffer = {
  league: 'atp',
  eventId: 'bdl:atp:15451:2-5',
  parentId: 325,
  season: 2025,
  question: 'Who wins?',
  start: clock() + 3600000,
  close: clock() + 4 * 3600000,
  entrants: [
    { id: 2, name: 'A' },
    { id: 5, name: 'B' },
  ],
  line: {
    source: 'books',
    vendors: ['test'],
    sampledTime: clock(),
    bookCount: 1,
    probs: [0.45, 0.55],
  },
}
const issue = jest.mocked(createSportsContract)
const original = process.env
beforeEach(() => {
  jest.resetAllMocks()
  process.env = { ...original, NEXT_PUBLIC_SPORTS_BDL_ENABLED: 'true' }
  delete process.env.BDL_FIXTURE_DIR
  jest.mocked(readLeagueAutomation).mockResolvedValue([
    {
      scope: 'atp',
      enabled: true,
      baseAnte: 100,
      cap: null,
      kickoffKeepAmount: null,
    },
  ])
  jest.mocked(existingMajorGroups).mockResolvedValue(['g'])
  jest.mocked(getMajorSettings).mockResolvedValue({
    league: 'atp',
    startsOn: '1970-01-01',
    baseAnte: 100,
    groupSlugs: ['sports'],
    waveLeagueKeys: ['atp'],
    limits: {
      perLeagueDailyAnte: null,
      perWaveAnte: null,
      globalOpenAnte: null,
    },
  })
  issue.mockImplementation(async (_pg, _user, _p, options) => {
    const decision = await options!.chooseAnte!(conn)
    options!.assertFundingEnabled!()
    expect(decision.ante).toBe(100)
    return { id: 'c' } as Contract
  })
})
afterEach(() => {
  process.env = original
})
it('passes immutable participant bindings, opening percentages and a locked configured ante to native funding', async () => {
  expect(await fundEntrantOffer(conn, offer, creator, clock)).toMatchObject({
    status: 'created',
  })
  expect(issue.mock.calls[0][2]).toMatchObject({
    sportsEntrantEvent: { parentId: 325, season: 2025 },
    sportsEntrantIds: [2, 5],
    answers: ['A', 'B'],
    sportsMarketType: 'moneyline',
    answerProbs: [45, 55.00000000000001],
  })
  expect(requireBdlCreationBudget).toHaveBeenCalledWith(
    conn,
    expect.objectContaining({
      leagueKey: 'atp',
      expectedBaseAnte: 100,
      ante: 100,
    })
  )
})
it('never funds disabled, changed, stale, unpriced or misbound games', async () => {
  for (const changed of [
    { ...offer, entrants: [offer.entrants[0], { id: 8, name: 'C' }] },
    { ...offer, line: { ...offer.line, source: 'none' as const } },
    { ...offer, line: { ...offer.line, sampledTime: clock() - 86400000 } },
  ])
    expect((await fundEntrantOffer(conn, changed, creator, clock)).status).toBe(
      'skipped'
    )
  expect(issue).not.toHaveBeenCalled()
  jest
    .mocked(readLeagueAutomation)
    .mockResolvedValueOnce([
      {
        scope: 'atp',
        enabled: true,
        baseAnte: 100,
        cap: null,
        kickoffKeepAmount: null,
      },
    ])
    .mockResolvedValueOnce([
      {
        scope: 'atp',
        enabled: false,
        baseAnte: 100,
        cap: null,
        kickoffKeepAmount: null,
      },
    ])
  expect((await fundEntrantOffer(conn, offer, creator, clock)).status).toBe(
    'skipped'
  )
  jest.mocked(conn.oneOrNone).mockResolvedValueOnce({ id: 'old-pair' })
  expect((await fundEntrantOffer(conn, offer, creator, clock)).status).toBe(
    'skipped'
  )
})
it('requires an esports allowlist check inside admission and gives the PGA native Other its residual starting probability', async () => {
  const cs: EntrantOffer = {
    ...offer,
    league: 'cs',
    eventId: 'bdl:cs:15451',
    line: {
      source: 'none',
      probs: [0.5, 0.5],
      bookCount: 0,
      vendors: [],
      sampledTime: clock(),
    },
  }
  const check = jest.fn(async () => false)
  expect((await fundEntrantOffer(conn, cs, creator, clock)).status).toBe(
    'skipped'
  )
  expect((await fundEntrantOffer(conn, cs, creator, clock, check)).status).toBe(
    'skipped'
  )
  expect(check).toHaveBeenCalledWith(conn)
  const pga: EntrantOffer = {
    ...offer,
    league: 'pga',
    eventId: 'bdl:pga:325',
    entrants: [...offer.entrants, { id: null, name: 'Other' }],
    line: { ...offer.line, probs: [0.4, 0.45, 0.15] },
  }
  expect((await fundEntrantOffer(conn, pga, creator, clock)).status).toBe(
    'created'
  )
  expect(issue.mock.calls.at(-1)?.[2]).toMatchObject({
    sportsMarketType: 'winner',
    addAnswersMode: 'ONLY_CREATOR',
    sportsEntrantIds: [2, 5, null],
    answers: ['A', 'B'],
    answerProbs: [40, 45],
  })
})

it('compares both funded names when a provider updates one ID on a voided match', async () => {
  const changed = {
    ...offer,
    eventId: 'bdl:atp:15451:2-8',
    entrants: [
      { id: 8, name: ' B ' },
      { id: 2, name: 'A' },
    ],
  }
  jest.mocked(conn.oneOrNone).mockResolvedValueOnce({ id: 'voided' })
  expect((await fundEntrantOffer(conn, changed, creator, clock)).status).toBe(
    'skipped'
  )
  expect(conn.oneOrNone).toHaveBeenCalledWith(
    expect.stringContaining("resolution is distinct from 'CANCEL'"),
    [MANIFOLD_SPORTS_USER_IDS, 'atp', '15451', ['b', 'a']]
  )
})

describe('Sports Admin preview and manual creation', () => {
  const db = {
    oneOrNone: jest.fn(),
    tx: jest.fn(),
  } as unknown as SupabaseDirectClient
  const off = {
    scope: 'atp',
    enabled: false,
    baseAnte: 100,
    cap: null,
    kickoffKeepAmount: null,
  }
  const budget = {
    reason: null,
    lowBalance: false,
  } as unknown as Awaited<ReturnType<typeof inspectBdlCreationBudget>>
  beforeEach(() => {
    jest
      .mocked(db.tx)
      .mockImplementation(async (fn: unknown) =>
        (fn as (tx: unknown) => Promise<unknown>)(db)
      )
    jest.mocked(readLeagueAutomation).mockResolvedValue([off])
    jest.mocked(findLockedSportsMarket).mockResolvedValue(null)
    jest.mocked(inspectBdlCreationBudget).mockResolvedValue(budget)
  })
  it('previews a switched-off league with every funding check and no write', async () => {
    const preview = { plannedAnte: 300 }
    expect(
      await fundEntrantOffer(db, offer, creator, clock, undefined, {
        manual: true,
        preview,
      })
    ).toEqual({ status: 'dry-run', ante: 100 })
    expect(issue).not.toHaveBeenCalled()
    expect(requireBdlCreationBudget).not.toHaveBeenCalled()
    expect(readLeagueAutomation).not.toHaveBeenCalled()
    expect(findLockedSportsMarket).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        sportsEventId: offer.eventId,
        sportsProvider: 'bdl',
        sportsEntrantIds: [2, 5],
      }),
      'moneyline'
    )
    // Earlier games in the same preview count against every cap.
    expect(inspectBdlCreationBudget).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        leagueKey: 'atp',
        expectedBaseAnte: 100,
        ante: 100,
      }),
      { dailyAnte: 300, waveAnte: 300, openAnte: 300, balanceDebits: 300 }
    )
    // Only the voided-matchup read touches contracts: a select.
    for (const [sql] of jest.mocked(db.oneOrNone).mock.calls)
      expect(String(sql).trim()).toMatch(/^select /)
  })
  it('the hourly job does not preview or fund a league that is off', async () => {
    for (const options of [{}, { preview: { plannedAnte: 0 } }])
      expect(
        await fundEntrantOffer(db, offer, creator, clock, undefined, options)
      ).toEqual({ status: 'skipped', reason: 'League disabled' })
    expect(inspectBdlCreationBudget).not.toHaveBeenCalled()
    expect(issue).not.toHaveBeenCalled()
  })
  it('reports existing markets, voided matchups and caps as the real run would', async () => {
    const preview = { manual: true, preview: { plannedAnte: 0 } }
    jest.mocked(findLockedSportsMarket).mockResolvedValueOnce({ id: 'live' })
    expect(
      await fundEntrantOffer(db, offer, creator, clock, undefined, preview)
    ).toEqual({ status: 'skipped', reason: 'market live already exists' })
    jest.mocked(db.oneOrNone).mockResolvedValueOnce({ id: 'old-pair' })
    expect(
      await fundEntrantOffer(db, offer, creator, clock, undefined, preview)
    ).toEqual({ status: 'skipped', reason: 'market old-pair already exists' })
    // A cap the earlier previewed events use up: tickable, with its ante.
    jest.mocked(inspectBdlCreationBudget).mockResolvedValueOnce({
      ...budget,
      reason: 'league-daily-cap',
    })
    expect(
      await fundEntrantOffer(db, offer, creator, clock, undefined, preview)
    ).toEqual({
      status: 'skipped',
      reason: 'BDL creation budget: league-daily-cap',
      ante: 100,
      capped: true,
    })
    // Not enough mana is not a cap: no other selection would fund it.
    jest.mocked(inspectBdlCreationBudget).mockResolvedValueOnce({
      ...budget,
      reason: 'low-balance',
    })
    expect(
      await fundEntrantOffer(db, offer, creator, clock, undefined, preview)
    ).toEqual({ status: 'skipped', reason: 'BDL creation budget: low-balance' })
    const check = jest.fn(async () => false)
    expect(
      await fundEntrantOffer(db, offer, creator, clock, check, preview)
    ).toEqual({ status: 'skipped', reason: 'Event no longer eligible' })
    expect(issue).not.toHaveBeenCalled()
  })
  it('holds a selected event whose ante rose above the previewed amount, under the funding lock', async () => {
    expect(
      await fundEntrantOffer(db, offer, creator, clock, undefined, {
        manual: true,
        maxAnte: 99,
      })
    ).toEqual({
      status: 'skipped',
      reason: 'ante exceeds the previewed amount; preview again',
    })
    // The ceiling is read after the budget lock and its settings check.
    expect(requireBdlCreationBudget).toHaveBeenCalledTimes(1)
    expect(
      await fundEntrantOffer(db, offer, creator, clock, undefined, {
        manual: true,
        maxAnte: 100,
      })
    ).toEqual({ status: 'created', contractId: 'c', ante: 100 })
  })
  it('creates a selected event of a switched-off league through the same budget, ante and settings checks', async () => {
    expect(
      await fundEntrantOffer(db, offer, creator, clock, undefined, {
        manual: true,
      })
    ).toEqual({ status: 'created', contractId: 'c', ante: 100 })
    expect(readLeagueAutomation).not.toHaveBeenCalled()
    expect(requireBdlCreationBudget).toHaveBeenCalledWith(
      conn,
      expect.objectContaining({ leagueKey: 'atp', ante: 100 })
    )
    expect(issue).toHaveBeenCalledTimes(1)
    expect(issue.mock.calls[0][3]).toMatchObject({
      minLeadMs: expect.any(Number),
    })
  })
})
