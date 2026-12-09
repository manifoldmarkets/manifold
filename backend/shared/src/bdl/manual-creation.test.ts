import type { LeagueAutomationRow } from 'common/bdl/league-automation'
import type { SupabaseDirectClient } from '../supabase/init'
import { runMajorCreation } from './create-major-markets'
import { runEsportsLeague } from './create-esports-markets'
import { runParticipantLeague } from './entrant-scheduler'
import { readLeagueAutomation } from './league-automation'
import { LeagueSwitchedOffError, runManualCreation } from './manual-creation'

jest.mock('../supabase/init', () => ({ createSupabaseDirectClient: jest.fn() }))
jest.mock('./create-major-markets', () => ({ runMajorCreation: jest.fn() }))
jest.mock('./create-esports-markets', () => ({ runEsportsLeague: jest.fn() }))
jest.mock('./entrant-scheduler', () => ({ runParticipantLeague: jest.fn() }))
jest.mock('./league-automation', () => ({ readLeagueAutomation: jest.fn() }))
jest.mock('./entrant-readers', () => ({
  isParticipantLeague: (key: string) => ['atp', 'pga', 'mma'].includes(key),
}))

const pg = {} as SupabaseDirectClient
const row = (scope: string, enabled: boolean): LeagueAutomationRow => ({
  scope,
  enabled,
  baseAnte: 100,
  cap: null,
  kickoffKeepAmount: null,
})
const master = process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
beforeEach(() => {
  jest.resetAllMocks()
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
  jest.mocked(runMajorCreation).mockResolvedValue({
    created: 0,
    wouldCreate: 1,
    skipped: 1,
    errors: 0,
    log: [
      {
        league: 'nba',
        eventId: 'bdl:nba:1',
        question: 'Away at Home, Oct 23',
        status: 'dry-run',
        reason: null,
        ante: 175,
        startTime: 1_800_000_000_000,
        answerLabels: ['Away', 'Home'],
        line: {
          source: 'books',
          probs: [0.6, 0.4],
          vendors: ['x'],
          bookCount: 1,
          sampledTime: 1,
        },
      },
      {
        league: 'nba',
        eventId: 'bdl:nba:2',
        question: null,
        status: 'skipped',
        reason: 'market already exists',
        contractId: 'c2',
      },
    ],
  })
  jest.mocked(runParticipantLeague).mockResolvedValue([
    {
      eventId: 'bdl:pga:1',
      question: 'Open',
      status: 'created',
      reason: null,
      ante: 300,
      contractId: 'c',
    },
  ])
  jest.mocked(runEsportsLeague).mockResolvedValue([])
})
afterEach(() => {
  if (master === undefined) delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
  else process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = master
})

it('previews any league while it is off, through its own creation path, and returns only display fields', async () => {
  jest.mocked(readLeagueAutomation).mockResolvedValue([row('nba', false)])
  const result = await runManualCreation(
    { league: 'nba', dryRun: true, role: 'api' },
    { pg }
  )
  expect(runMajorCreation).toHaveBeenCalledWith(
    {
      league: 'nba',
      dryRun: true,
      keys: undefined,
      manual: true,
      role: 'api',
    },
    { pg }
  )
  expect(result).toEqual({
    league: 'nba',
    created: 0,
    wouldCreate: 1,
    skipped: 1,
    errors: 0,
    log: [
      {
        league: 'nba',
        eventId: 'bdl:nba:1',
        question: 'Away at Home, Oct 23',
        status: 'dry-run',
        reason: null,
        startTime: 1_800_000_000_000,
        ante: 175,
        contractId: undefined,
      },
      {
        league: 'nba',
        eventId: 'bdl:nba:2',
        question: null,
        status: 'skipped',
        reason: 'market already exists',
        startTime: undefined,
        ante: undefined,
        contractId: 'c2',
      },
    ],
  })
})

it('creates selected games of an off league, and runs the job itself for a league that is on', async () => {
  jest.mocked(readLeagueAutomation).mockResolvedValue([row('pga', false)])
  const selected = await runManualCreation(
    {
      league: 'pga',
      dryRun: false,
      keys: ['bdl:pga:1'],
      maxAnte: 300,
      role: 'dev',
    },
    { pg }
  )
  expect(runParticipantLeague).toHaveBeenLastCalledWith(pg, 'pga', {
    manual: true,
    dryRun: false,
    keys: ['bdl:pga:1'],
    maxAnte: 300,
    role: 'dev',
  })
  expect(selected).toMatchObject({ created: 1, wouldCreate: 0 })
  jest.mocked(readLeagueAutomation).mockResolvedValue([row('nba', false)])
  await runManualCreation(
    {
      league: 'nba',
      dryRun: false,
      keys: ['bdl:nba:1', 'bdl:nba:2'],
      maxAnte: 175,
      role: 'api',
    },
    { pg }
  )
  // The team-game path enforces the ceiling per game under the funding lock.
  expect(runMajorCreation).toHaveBeenLastCalledWith(
    {
      league: 'nba',
      dryRun: false,
      keys: ['bdl:nba:1', 'bdl:nba:2'],
      manual: true,
      role: 'api',
      maxAntes: { 'bdl:nba:1': 175, 'bdl:nba:2': 175 },
    },
    { pg }
  )
  jest.mocked(readLeagueAutomation).mockResolvedValue([row('pga', true)])
  await runManualCreation({ league: 'pga', dryRun: false, role: 'api' }, { pg })
  expect(runParticipantLeague).toHaveBeenLastCalledWith(pg, 'pga', {
    manual: undefined,
    dryRun: false,
    keys: undefined,
    role: 'api',
  })
  jest.mocked(readLeagueAutomation).mockResolvedValue([row('nba', true)])
  await runManualCreation({ league: 'nba', dryRun: false, role: 'api' }, { pg })
  expect(runMajorCreation).toHaveBeenLastCalledWith(
    {
      league: 'nba',
      dryRun: false,
      keys: undefined,
      manual: undefined,
      role: 'api',
    },
    { pg }
  )
})

it('refuses "create now" while the league is off, before any creation work', async () => {
  for (const league of ['nba', 'mma', 'cs'] as const) {
    jest.mocked(readLeagueAutomation).mockResolvedValue([row(league, false)])
    await expect(
      runManualCreation({ league, dryRun: false, role: 'api' }, { pg })
    ).rejects.toBeInstanceOf(LeagueSwitchedOffError)
    // An empty selection is not a selection.
    await expect(
      runManualCreation(
        { league, dryRun: false, keys: [], role: 'api' },
        { pg }
      )
    ).rejects.toBeInstanceOf(LeagueSwitchedOffError)
  }
  expect(runMajorCreation).not.toHaveBeenCalled()
  expect(runParticipantLeague).not.toHaveBeenCalled()
  expect(runEsportsLeague).not.toHaveBeenCalled()
})

it('previews an esports title with its stored tournament families', async () => {
  jest
    .mocked(readLeagueAutomation)
    .mockResolvedValue([
      { ...row('valorant', false), esportsTournaments: ['VCT'] },
    ])
  await runManualCreation(
    { league: 'valorant', dryRun: true, role: 'api' },
    { pg }
  )
  expect(runEsportsLeague).toHaveBeenCalledWith(pg, 'valorant', ['VCT'], {
    manual: true,
    dryRun: true,
    keys: undefined,
    role: 'api',
  })
})

it('needs the previewed ceiling to create selected games', async () => {
  jest.mocked(readLeagueAutomation).mockResolvedValue([row('nba', true)])
  for (const maxAnte of [undefined, 0, 1.5, 10_001])
    await expect(
      runManualCreation(
        {
          league: 'nba',
          dryRun: false,
          keys: ['bdl:nba:1'],
          maxAnte,
          role: 'api',
        },
        { pg }
      )
    ).rejects.toThrow('previewed maximum ante')
  expect(runMajorCreation).not.toHaveBeenCalled()
})

it('marks preview rows held only by a cap, so they can be ticked instead', async () => {
  jest.mocked(readLeagueAutomation).mockResolvedValue([row('nba', true)])
  const decision = {
    league: 'nba' as const,
    eventId: 'bdl:nba:3',
    question: 'Away at Home',
    status: 'skipped' as const,
    reason: 'league-daily-cap',
    ante: 175,
  }
  jest.mocked(runMajorCreation).mockResolvedValue({
    created: 0,
    wouldCreate: 0,
    skipped: 2,
    errors: 0,
    log: [
      decision,
      { ...decision, eventId: 'bdl:nba:4', reason: 'low-balance' },
    ],
  })
  const preview = await runManualCreation(
    { league: 'nba', dryRun: true, role: 'api' },
    { pg }
  )
  expect(preview.log.map((r) => r.capped)).toEqual([true, undefined])
  const receipt = await runManualCreation(
    {
      league: 'nba',
      dryRun: false,
      keys: ['bdl:nba:3'],
      maxAnte: 175,
      role: 'api',
    },
    { pg }
  )
  expect(receipt.log.map((r) => r.capped)).toEqual([undefined, undefined])
})

it('caps a selection at 200 games and needs the rollout and the league row', async () => {
  const keys = Array.from({ length: 201 }, (_, i) => 'bdl:nba:' + (i + 1))
  await expect(
    runManualCreation(
      { league: 'nba', dryRun: false, keys, role: 'api' },
      { pg }
    )
  ).rejects.toThrow('at most 200')
  jest.mocked(readLeagueAutomation).mockResolvedValue([])
  await expect(
    runManualCreation({ league: 'nba', dryRun: true, role: 'api' }, { pg })
  ).rejects.toThrow('settings unavailable')
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
  await expect(
    runManualCreation({ league: 'nba', dryRun: true, role: 'api' }, { pg })
  ).rejects.toThrow('disabled')
  expect(runMajorCreation).not.toHaveBeenCalled()
})
