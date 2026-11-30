import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import type { User } from 'common/user'
import type { Contract } from 'common/contract'
import type { SupabaseTransaction } from '../supabase/init'
import { createSportsContract } from '../sports-markets'
import { requireBdlCreationBudget } from './creation-budget'
import { readLeagueAutomation } from './league-automation'
import { existingMajorGroups, getMajorSettings } from './major-settings'
import { fundEntrantOffer } from './fund-entrant-offer'
import type { EntrantOffer } from './entrant-markets'
jest.mock('../sports-markets', () => ({
  createSportsContract: jest.fn(),
  SportsGameStartedError: class extends Error {},
  SportsMarketAlreadyExistsError: class extends Error {},
}))
jest.mock('./creation-budget', () => ({
  requireBdlCreationBudget: jest.fn(),
  BdlCreationBudgetError: class extends Error {},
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
