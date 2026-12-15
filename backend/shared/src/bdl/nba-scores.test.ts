import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { join } from 'path'
import * as pgPromise from 'pg-promise'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { resolveOddsSportsMarkets } from 'scheduler/jobs/sports-odds-resolve'
import { BdlClientOptions, createBdlClient } from '../balldontlie-client'
import { pollOddsScoresAndResolve } from '../odds-markets'
import { publishSportsLiveScore } from '../publish-sports-live-score'
import { createSupabaseDirectClient } from '../supabase/init'
import { hasOddsApiKey } from '../the-odds-api-client'
import { log as monitoringLog } from '../monitoring/log'
import { fetchMajorGames } from './major-games'
import * as nbaScores from './nba-scores'
import { nbaScorePatch } from './nba-scores'
import { settlePendingMajorGames as settlePendingNbaGames } from './settle-nba-game'
jest.mock('./settle-nba-game', () => ({
  settlePendingMajorGames: jest.fn().mockResolvedValue(''),
}))

jest.mock('../balldontlie-client', () => ({
  ...jest.requireActual('../balldontlie-client'),
  createBdlClient: jest.fn(),
}))
jest.mock('./request-stats', () => ({
  recordServiceBdlResponse: jest.fn(),
  reportBdlRequestIssue: jest.fn(),
}))
jest.mock('../supabase/init', () => ({ createSupabaseDirectClient: jest.fn() }))
jest.mock('../utils', () => ({
  isProd: () => true,
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('../publish-sports-live-score', () => ({
  publishSportsLiveScore: jest.fn(),
}))
jest.mock('../the-odds-api-client', () => ({ hasOddsApiKey: jest.fn() }))
jest.mock('../odds-markets', () => ({
  newScorePollState: () => ({}),
  pollOddsScoresAndResolve: jest.fn(),
}))

type Row = Record<string, unknown>
const fixture = (name: string, league = 'nba'): Row =>
  JSON.parse(
    readFileSync(
      join(
        __dirname,
        '../../test/fixtures/bdl',
        league,
        'games__recorded-' + name + '.json'
      ),
      'utf8'
    )
  ).data[0]
const live = fixture('76ers-bucks-live')
const final = fixture('76ers-bucks-final')
const kickoff = String(live.datetime)
const phase = 'Regular Season (BDL)'
const competition = 'nba-regular-2026-27'
const pgp = pgPromise()
let db: PGlite
const rows = async (sql: string, params?: unknown[]) =>
  (await db.query<Row>(pgp.as.format(sql, params))).rows
let beforeCandidates: (() => Promise<void>) | undefined
let beforeSettings: (() => Promise<void>) | undefined
let afterWrite: ((id: string) => Promise<unknown>) | undefined
const pg = {
  manyOrNone: async (sql: string, params: unknown[]) => {
    await beforeCandidates?.()
    return rows(sql, params)
  },
  oneOrNone: async (sql: string, params: unknown[]) => {
    // Freeze only the test database's clock alongside the provider fixture.
    const at = (lockedTime ?? now) / 1000
    const result =
      (
        await rows(
          sql.replace('clock_timestamp()', 'to_timestamp(' + at + ')'),
          params
        )
      )[0] ?? null
    if (result) await afterWrite?.(String(params[1]))
    return result
  },
  map: async (sql: string, params: unknown[], map: (row: Row) => unknown) => {
    if (sql.includes('from sports_score_polling')) await beforeSettings?.()
    return (await rows(sql, params)).map(map)
  },
} as unknown as ReturnType<typeof createSupabaseDirectClient>
let now: number
let lockedTime: number | undefined
let wire: Row[]
let wireStatus = 200
let detail: Row | null
let beforeResponse: (() => Promise<unknown>) | undefined
const requests: URL[] = []
const makeClient = jest.requireActual<typeof import('../balldontlie-client')>(
  '../balldontlie-client'
).createBdlClient
const restore = {
  master: process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED,
  key: process.env.BALLDONTLIE_API_KEY,
}
let seq = 0
async function market(fields: Row = {}) {
  const id = 'game' + ++seq
  const data = {
    sportsProvider: 'bdl',
    sportsLeagueKey: 'nba',
    sportsMarketType: 'moneyline',
    sportsStartKnown: true,
    sportsFundedAnswerIds: ['visitors', 'hosts'],
    sportsEntrantIds: [17, 23],
    sportsEventId: 'bdl:nba:21718156',
    sportsHomeTeamId: '23',
    sportsHomeTeam: 'Philadelphia 76ers',
    sportsAwayTeam: 'Milwaukee Bucks',
    sportsAwayTeamId: '17',
    sportsCompetitionId: competition,
    sportsStartTimestamp: kickoff,
    ...fields,
  }
  await db.query(
    "insert into contracts values ($1,$2,'MANA','public',false,null,'cpmm-multi-2',$3,$4::jsonb)",
    [
      id,
      MANIFOLD_SPORTS_USER_IDS[0],
      new Date(Date.parse(kickoff) + 3 * 3_600_000),
      JSON.stringify(data),
    ]
  )
  return id
}
const stored = async (id: string) =>
  (
    await db.query<{ data: Row }>('select data from contracts where id = $1', [
      id,
    ])
  ).rows[0].data
jest.setTimeout(30_000)
beforeAll(async () => {
  db = new PGlite()
  await db.exec(`create table contracts(id text primary key, creator_id text, token text, visibility text, deleted boolean, resolution text, mechanism text, close_time timestamptz, data jsonb);
    create table contract_edits(id serial primary key, contract_id text, idempotency_key text);
    create table sports_score_polling(target text,interval_seconds integer,updated_by text,updated_time timestamptz);
    create table sports_competition_switches(competition_id text,phase text,enabled boolean,updated_by text,updated_time timestamptz);`)
})
beforeEach(async () => {
  jest.clearAllMocks()
  jest.mocked(createSupabaseDirectClient).mockReturnValue(pg)
  jest.mocked(hasOddsApiKey).mockReturnValue(false)
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
  process.env.BALLDONTLIE_API_KEY = 'offline-test'
  await db.exec(
    'truncate contracts,contract_edits,sports_score_polling,sports_competition_switches'
  )
  await db.query(
    'insert into sports_competition_switches values($1,$2,true,null,null)',
    [competition, phase]
  )
  await db.exec(
    "insert into sports_score_polling values ('league:nba',60,null,null)"
  )
  now = Date.parse('2026-11-21T18:19:40.469Z')
  jest.spyOn(Date, 'now').mockImplementation(() => now)
  wire = [live]
  wireStatus = 200
  detail = null
  requests.length = 0
  lockedTime = undefined
  beforeResponse = undefined
  beforeCandidates = undefined
  beforeSettings = undefined
  afterWrite = undefined
  const clock = {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms
    },
  }
  jest
    .mocked(createBdlClient)
    .mockImplementation((opts: BdlClientOptions = {}) =>
      makeClient({
        ...opts,
        clock,
        transport: async (url) => {
          requests.push(new URL(url))
          await beforeResponse?.()
          const response = /\/games\/\d+$/.test(new URL(url).pathname)
            ? detail
            : wire
          return new Response(JSON.stringify({ data: response }), {
            status: wireStatus,
          })
        },
      })
    )
})
afterEach(() => jest.restoreAllMocks())
afterAll(async () => {
  for (const [key, value] of Object.entries({
    NEXT_PUBLIC_SPORTS_BDL_ENABLED: restore.master,
    BALLDONTLIE_API_KEY: restore.key,
  })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await db.close()
})

it('runs the recorded NBA game on the native tick without an Odds credential; binds both orientations and the actual close', async () => {
  const home = await market(),
    reversed = await market({
      sportsHomeTeamId: '17',
      sportsAwayTeamId: '23',
      sportsHomeTeam: 'Milwaukee Bucks',
      sportsAwayTeam: 'Philadelphia 76ers',
    })
  await resolveOddsSportsMarkets()
  expect(requests.map((r) => r.pathname)).toEqual(['/nba/v1/games'])
  expect(await stored(home)).toMatchObject({
    sportsHomeScore: 8,
    sportsAwayScore: 15,
    sportsLiveStatus: 'IN_PLAY',
    sportsLiveUpdatedTime: now,
    sportsScoreUpdatedTime: null,
  })
  expect(await stored(reversed)).toMatchObject({
    sportsHomeScore: 15,
    sportsAwayScore: 8,
  })
  expect(publishSportsLiveScore).toHaveBeenCalledTimes(2)
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(1)
  wire = [final]
  now = Date.parse('2026-11-21T20:46:05.674Z')
  await resolveOddsSportsMarkets()
  expect(await stored(home)).toMatchObject({
    closeTime: now,
    sportsHomeScore: 132,
    sportsAwayScore: 129,
    sportsLiveStatus: 'FINISHED',
    sportsFinalObservation: expect.objectContaining({
      sportsEventId: 'bdl:nba:21718156',
      sportsAwayScore: 129,
      sportsHomeScore: 132,
      sportsHomeTeamId: '23',
      sportsLiveUpdatedTime: now,
    }),
  })
  expect(
    (await rows('select resolution from contracts')).map((r) => r.resolution)
  ).toEqual([null, null])
  expect(publishSportsLiveScore).toHaveBeenCalledTimes(4)
  now += 60_000
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(2)
  expect(pollOddsScoresAndResolve).not.toHaveBeenCalled()
})

it.each([false, true])(
  'checks a funded NFL tie against its event and postseason status after a season relabel (postseason=%s)',
  async (postseason) => {
    const start = '2027-11-22T18:00:00.000Z'
    now = Date.parse(start) + 4 * 3_600_000
    const id = await market({
      sportsLeagueKey: 'nfl',
      sportsCompetitionId: 'nfl-regular-2027',
      sportsCompetitionPhase: phase,
      sportsEventId: 'bdl:nfl:1392367',
      sportsStartTimestamp: start,
      sportsHomeTeamId: '3',
      sportsHomeTeam: 'Buffalo Bills',
      sportsAwayTeamId: '5',
      sportsAwayTeam: 'Miami Dolphins',
      sportsEntrantIds: [5, 3],
    })
    const game = {
      ...fixture('major-slate', 'nfl'),
      date: start,
      season: 2026,
      postseason,
      status: 'Final',
      status_state: 'final',
      home_team_score: 24,
      visitor_team_score: 24,
    }
    wire = [game]
    detail = game
    await nbaScores.pollMajorScores(pg, new Map(), undefined, ['nfl'])
    const observed = (await stored(id)).sportsFinalObservation
    if (postseason) expect(observed).toBeUndefined()
    else
      expect(observed).toMatchObject({
        sportsEventId: 'bdl:nfl:1392367',
        sportsHomeScore: 24,
        sportsAwayScore: 24,
        sportsLiveStatus: 'FINISHED',
      })
  }
)

it('records the actual closing millisecond when a final arrives at the deadline', async () => {
  const id = await market()
  wire = [final]
  now = Date.parse('2026-11-21T21:00:00Z')
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(1)
  expect(await stored(id)).toMatchObject({
    sportsLiveStatus: 'FINISHED',
    closeTime: now,
  })
  expect(publishSportsLiveScore).toHaveBeenCalledTimes(1)
})

it('keeps scheduled, unknown, malformed, replaced and conflicted siblings out of the healthy score', async () => {
  const healthy = await market()
  const badRows: Row[] = [
    fixture('major-slate'),
    { ...live, status_state: 'unknown' },
    { ...live, home_team_score: -1 },
    { ...live, visitor_team_score: null },
    { ...live, visitor_team: null },
    { ...live, home_team: live.visitor_team },
    { ...live, status_state: 'final', home_team_score: 15 },
  ]
  const siblings: string[] = []
  for (const [i, raw] of badRows.entries()) {
    const id = 99 + i
    siblings.push(await market({ sportsEventId: 'bdl:nba:' + id }))
    wire.push({ ...raw, id })
  }
  siblings.push(await market({ sportsHomeTeamId: '999' }))
  siblings.push(await market({ sportsEventId: 'bdl:nba:201' }))
  wire.push({ ...live, id: 201 }, { ...live, id: 201, home_team_score: 42 })
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(1)
  expect(publishSportsLiveScore).toHaveBeenCalledTimes(1)
  expect((await stored(healthy)).sportsHomeScore).toBe(8)
  for (const id of siblings)
    expect((await stored(id)).sportsLiveStatus).toBeUndefined()
})

it('per-game cadence overrides the league and continues after creation is stopped, with no I/O while the master is off', async () => {
  const id = await market()
  await db.exec('update sports_score_polling set interval_seconds=0')
  await resolveOddsSportsMarkets()
  await db.query('insert into sports_score_polling values ($1,30,null,null)', [
    'game:' + id,
  ])
  await db.exec('update sports_competition_switches set enabled=false')
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(1)
  now += 30_000
  delete process.env.BALLDONTLIE_API_KEY
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(1)
  process.env.BALLDONTLIE_API_KEY = 'offline-test'
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
  jest.mocked(hasOddsApiKey).mockReturnValue(true)
  jest.mocked(pollOddsScoresAndResolve).mockResolvedValue({
    polled: 0,
    live: 0,
    resolved: 0,
    pending: 0,
    errors: 0,
  })
  await resolveOddsSportsMarkets()
  expect(pollOddsScoresAndResolve).toHaveBeenCalledTimes(1)
  expect(requests).toHaveLength(1)
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
  jest.mocked(hasOddsApiKey).mockReturnValue(false)
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(2)
  // A live read is due 2 s early, for a tick that starts a moment late.
  now += 27_999
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(2)
  now++
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(3)
  await db.exec("delete from sports_score_polling where target like 'game:%'")
  now += 60_000
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(3)
})

describe('live score cadence on the 10-second tick', () => {
  // When each tick that read the slate ran, relative to the first tick.
  async function readTicks(ticks: number[]) {
    const attempts: nbaScores.NbaPollAttempts = new Map()
    const start = now
    const read: number[] = []
    for (const tick of ticks) {
      now = start + tick
      const before = requests.length
      await nbaScores.pollNbaScores(pg, attempts)
      if (requests.length > before) read.push(tick)
    }
    return read
  }
  const everyTenSeconds = [0, 10, 20, 30, 40, 50, 60].map((s) => s * 1000)

  it('reads a live game at Auto (10 s) with no league row: every tick', async () => {
    await db.exec('delete from sports_score_polling')
    const id = await market()
    expect(await readTicks(everyTenSeconds)).toEqual(everyTenSeconds)
    expect((await stored(id)).sportsLiveStatus).toBe('IN_PLAY')
  })

  it('reads at 10 s on every tick, even one that starts early', async () => {
    await db.exec('update sports_score_polling set interval_seconds=10')
    await market()
    const ticks = [0, 10_000, 18_500, 30_000, 40_000]
    expect(await readTicks(ticks)).toEqual(ticks)
  })

  it('keeps a 15 s league to every second tick when a tick runs late', async () => {
    await db.exec('update sports_score_polling set interval_seconds=15')
    await market()
    expect(await readTicks([0, 10_000, 21_000, 30_000, 40_000])).toEqual([
      0, 21_000, 40_000,
    ])
  })

  it('a game override beats Auto, and an explicit 0 turns live reads off', async () => {
    await db.exec('delete from sports_score_polling')
    const fast = await market()
    await db.query(
      'insert into sports_score_polling values ($1,10,null,null)',
      ['game:' + fast]
    )
    expect(await readTicks([0, 10_000, 20_000])).toEqual([0, 10_000, 20_000])
    await db.exec('truncate contracts')
    await db.exec(
      "insert into sports_score_polling values ('league:nba',0,null,null)"
    )
    await market()
    // Before the game is due to end, only live reads would call.
    expect(await readTicks(everyTenSeconds)).toEqual([])
  })
})

it('keeps an authorized Odds tick independent of a slow NBA read and coalesces concurrent NBA ticks', async () => {
  const id = await market()
  let started!: () => void
  const reading = new Promise<void>((resolve) => {
    started = resolve
  })
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  beforeResponse = () => {
    started()
    return pending
  }
  jest.mocked(hasOddsApiKey).mockReturnValue(true)
  jest.mocked(pollOddsScoresAndResolve).mockResolvedValue({
    polled: 0,
    live: 0,
    resolved: 0,
    pending: 0,
    errors: 0,
  })
  await resolveOddsSportsMarkets()
  await reading
  await resolveOddsSportsMarkets()
  expect(pollOddsScoresAndResolve).toHaveBeenCalledTimes(2)
  expect(requests).toHaveLength(1)
  expect(publishSportsLiveScore).not.toHaveBeenCalled()
  jest.mocked(hasOddsApiKey).mockReturnValue(false)
  const completed = resolveOddsSportsMarkets()
  finish()
  await completed
  expect((await stored(id)).sportsLiveStatus).toBe('IN_PLAY')
})

it.each(['game', 'league'])(
  'rechecks the %s opt-out between two finals from one slate',
  async (scope) => {
    const first = await market()
    const second = await market({ sportsEventId: 'bdl:nba:101' })
    wire = [final, { ...final, id: 101 }]
    // Before finals-only cadence starts, a live read may report an early final.
    now = Date.parse('2026-11-21T20:09:00Z')
    let held = ''
    afterWrite = async (written) => {
      afterWrite = undefined
      held = written === first ? second : first
      if (scope === 'league')
        await db.exec('update sports_score_polling set interval_seconds=0')
      else
        await db.query(
          'insert into sports_score_polling values ($1,0,null,null)',
          ['game:' + held]
        )
    }
    await resolveOddsSportsMarkets()
    expect(requests).toHaveLength(1)
    expect(publishSportsLiveScore).toHaveBeenCalledTimes(
      scope === 'game' ? 1 : 0
    )
    expect((await stored(held)).sportsLiveStatus).toBeUndefined()
    expect(
      (await stored(held === first ? second : first)).sportsLiveStatus
    ).toBe('FINISHED')

    await db.exec('update sports_competition_switches set enabled=true')
    await db.exec('update sports_score_polling set interval_seconds=60')
    now += 60_000
    await resolveOddsSportsMarkets()
    expect((await stored(held)).sportsLiveStatus).toBe('FINISHED')
    expect(publishSportsLiveScore).toHaveBeenCalledTimes(
      scope === 'game' ? 2 : 1
    )
  }
)

it('suppresses a publish when the game is disabled during an issued score write', async () => {
  const id = await market()
  afterWrite = () =>
    db.query('insert into sports_score_polling values ($1,0,null,null)', [
      'game:' + id,
    ])
  await resolveOddsSportsMarkets()
  expect((await stored(id)).sportsLiveStatus).toBe('IN_PLAY')
  expect(publishSportsLiveScore).not.toHaveBeenCalled()
})

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

it.each(['candidate scan', 'quota permission', 'provider response'])(
  'starts a replacement tick after a stalled %s and discards the abandoned result',
  async (stage) => {
    const id = await market()
    const entered = deferred()
    const blocked = deferred()
    const stall = () => {
      entered.release()
      return blocked.promise
    }
    let settingsReads = 0
    if (stage === 'candidate scan') beforeCandidates = stall
    // Due-market discovery, then client authorization, then the shared quota grant.
    if (stage === 'quota permission')
      beforeSettings = async () => {
        if (++settingsReads === 3) await stall()
      }
    if (stage === 'provider response') beforeResponse = stall
    const timers = jest.spyOn(global, 'setTimeout')
    const polls = jest.spyOn(nbaScores, 'pollMajorScores')
    const first = resolveOddsSportsMarkets()
    await entered.promise
    const coalesced = resolveOddsSportsMarkets()
    expect(polls).toHaveBeenCalledTimes(1)
    const timeout = timers.mock.calls.find(([, ms]) => ms === 180_000)
    expect(timeout).toBeDefined()
    now += 180_000
    timeout![0]()
    await Promise.all([first, coalesced])
    expect((await stored(id)).sportsLiveStatus).toBeUndefined()

    beforeCandidates = undefined
    beforeSettings = undefined
    const replacement = deferred()
    const complete = deferred()
    beforeResponse = () => {
      replacement.release()
      return complete.promise
    }
    const fresh = resolveOddsSportsMarkets()
    // Even the abandoned quota check must give up its shared grant before it returns.
    await replacement.promise
    blocked.release()
    await Promise.allSettled([polls.mock.results[0].value])
    expect((await stored(id)).sportsLiveStatus).toBeUndefined()
    expect(publishSportsLiveScore).not.toHaveBeenCalled()
    const concurrent = resolveOddsSportsMarkets()
    expect(polls).toHaveBeenCalledTimes(2)
    complete.release()
    await Promise.all([fresh, concurrent])
    expect(requests).toHaveLength(stage === 'provider response' ? 2 : 1)
    expect((await stored(id)).sportsLiveStatus).toBe('IN_PLAY')
    expect(publishSportsLiveScore).toHaveBeenCalledTimes(1)
  }
)

it('rechecks identity, visibility and actual close after a slow fetch, and settles when the creation switch is off', async () => {
  const changed = await market(),
    hidden = await market(),
    extended = await market(),
    healthy = await market()
  wire = [final]
  now = Date.parse('2026-11-21T21:01:00Z')
  beforeResponse = async () => {
    await db.query(
      `update contracts set data=jsonb_set(data,'{sportsEventId}','"bdl:nba:123"') where id=$1`,
      [changed]
    )
    await db.query("update contracts set visibility='private' where id=$1", [
      hidden,
    ])
    await db.query(
      "update contracts set close_time=close_time+interval '1 hour' where id=$1",
      [extended]
    )
  }
  await resolveOddsSportsMarkets()
  expect((await stored(healthy)).sportsLiveStatus).toBe('FINISHED')
  for (const id of [changed, hidden, extended])
    expect((await stored(id)).sportsLiveStatus).toBeUndefined()
  beforeResponse = () =>
    db.exec('update sports_competition_switches set enabled=false')
  const pending = await market()
  now += 60_000
  await resolveOddsSportsMarkets()
  expect((await stored(pending)).sportsLiveStatus).toBe('FINISHED')
})

it('commits both verified finals before the first broadcast and preserves an earlier close', async () => {
  const first = await market()
  const second = await market({ sportsEventId: 'bdl:nba:101' })
  const earlier = Date.parse(kickoff) + 90 * 60_000
  await db.query('update contracts set close_time=$1 where id=$2', [
    new Date(earlier),
    second,
  ])
  wire = [final, { ...final, id: 101 }]
  now = Date.parse('2026-11-21T20:46:05.674Z')
  let atFirstBroadcast: Row[] = []
  jest.mocked(publishSportsLiveScore).mockImplementationOnce(async () => {
    atFirstBroadcast = await Promise.all([stored(first), stored(second)])
    throw new Error('isolated delivery failure')
  })
  await resolveOddsSportsMarkets()
  expect(atFirstBroadcast).toEqual([
    expect.objectContaining({
      sportsLiveStatus: 'FINISHED',
      closeTime: now,
    }),
    expect.objectContaining({
      sportsLiveStatus: 'FINISHED',
      closeTime: earlier,
    }),
  ])
  expect(requests).toHaveLength(1)
  expect(publishSportsLiveScore).toHaveBeenCalledTimes(2)
})

it('certifies a listed final at its locked trading cutoff before any unrelated detail fetch', async () => {
  const known = await market()
  await market({ sportsEventId: 'bdl:nba:999' })
  wire = [final]
  now = Date.parse('2026-11-21T20:46:05.674Z')
  const received = now
  lockedTime = received + 5000
  let duringDetail: Row | undefined
  beforeResponse = async () => {
    if (requests[requests.length - 1]?.pathname.endsWith('/999'))
      duringDetail = await stored(known)
  }
  await nbaScores.pollNbaScores(pg, new Map())
  expect(duringDetail).toMatchObject({
    sportsLiveStatus: 'FINISHED',
    sportsFinalCutoffTime: lockedTime,
    closeTime: lockedTime,
    sportsFinalObservation: { sportsLiveUpdatedTime: received },
  })
})

it('shares a verified final with slower siblings without advancing their poll clocks', async () => {
  const fast = await market()
  const slow = await market()
  const disabled = await market()
  const revoked = await market()
  const other = await market({ sportsEventId: 'bdl:nba:101' })
  await db.exec('update sports_score_polling set interval_seconds=300')
  await db.query(
    'insert into sports_score_polling values ($1,60,null,null),($2,0,null,null)',
    ['game:' + fast, 'game:' + disabled]
  )
  const attempts: nbaScores.NbaPollAttempts = new Map()
  const poll = () => nbaScores.pollNbaScores(pg, attempts)
  const firstAt = now
  await poll()
  now += 60_000
  wire = [{ ...live, home_team_score: 9 }]
  await poll()
  expect((await stored(fast)).sportsHomeScore).toBe(9)
  expect((await stored(slow)).sportsHomeScore).toBe(8)
  expect(attempts.get(slow)).toEqual({ live: firstAt })

  now += 60_000
  wire = [final, { ...final, id: 101 }]
  beforeResponse = () =>
    db.query('insert into sports_score_polling values ($1,0,null,null)', [
      'game:' + revoked,
    ])
  let visible: Row[] = []
  jest.mocked(publishSportsLiveScore).mockImplementationOnce(async () => {
    visible = await Promise.all([stored(fast), stored(slow)])
  })
  await poll()
  expect(visible).toEqual(
    [fast, slow].map(() =>
      expect.objectContaining({
        sportsLiveStatus: 'FINISHED',
        sportsHomeScore: 132,
        sportsAwayScore: 129,
        closeTime: now,
      })
    )
  )
  expect(attempts.get(slow)).toEqual({ live: firstAt })
  expect(attempts.get(fast)).toEqual({ live: now })
  expect((await stored(disabled)).sportsLiveStatus).toBeUndefined()
  expect((await stored(revoked)).sportsLiveStatus).toBe('IN_PLAY')
  expect((await stored(other)).sportsLiveStatus).toBeUndefined()
  await poll()
  expect(requests).toHaveLength(3)
})

it('does not switch a requesting market to a finals check that was not due after live is disabled', async () => {
  const id = await market()
  now = Date.parse('2026-11-21T20:10:00Z')
  const attempts: nbaScores.NbaPollAttempts = new Map()
  await nbaScores.pollNbaScores(pg, attempts)
  now += 60_000
  wire = [final]
  beforeResponse = () =>
    db.exec('update sports_score_polling set interval_seconds=0')
  await nbaScores.pollNbaScores(pg, attempts)
  expect(requests).toHaveLength(2)
  expect((await stored(id)).sportsLiveStatus).toBe('IN_PLAY')
  expect((await stored(id)).closeTime).toBeUndefined()
})

it('retains the 300-second live cadence under 60-second finals checks', async () => {
  const id = await market()
  await db.exec(
    "update sports_score_polling set interval_seconds=300; insert into sports_score_polling values ('finals',60,null,null)"
  )
  now = Date.parse('2026-11-21T20:10:00Z')
  for (let minute = 0; minute <= 5; minute++) {
    wire = [{ ...live, home_team_score: 80 + minute }]
    await resolveOddsSportsMarkets()
    expect((await stored(id)).sportsHomeScore).toBe(minute === 5 ? 85 : 80)
    now += 60_000
  }
  expect(requests).toHaveLength(6)
  expect(publishSportsLiveScore).toHaveBeenCalledTimes(2)
})

it('uses the official final despite attention, forfeits or a stale clock, and waits for missing results', async () => {
  await db.exec('update sports_score_polling set interval_seconds=0')
  now = Date.parse('2026-11-21T20:09:59.999Z')
  const good = await market({ sportsAttentionReason: 'Check fixture' })
  const cancel = await market({ sportsEventId: 'bdl:nba:100' })
  const missing = await market({ sportsEventId: 'bdl:nba:101' })
  const tied = await market({ sportsEventId: 'bdl:nba:102' })
  const named = await market({ sportsAwayTeam: 'Unconfirmed team' })
  wire = [
    { ...final, status: 'Forfeit', period: 2, time: 'Q4 1:31' },
    {
      ...final,
      id: 100,
      status_state: 'canceled',
      home_team_score: null,
      visitor_team_score: null,
    },
    { ...final, id: 101, visitor_team_score: null },
    { ...final, id: 102, visitor_team_score: 132 },
  ]
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(0)
  now++
  await resolveOddsSportsMarkets()
  expect(requests).toHaveLength(1)
  expect(await stored(good)).toMatchObject({
    sportsLiveStatus: 'FINISHED',
    closeTime: now,
    sportsAttentionReason: 'Check fixture',
  })
  expect(await stored(cancel)).toMatchObject({
    sportsLiveStatus: 'CANCELLED',
    closeTime: now,
    sportsFinalObservation: expect.objectContaining({
      sportsHomeScore: null,
      sportsAwayScore: null,
    }),
  })
  for (const id of [missing, tied, named])
    expect((await stored(id)).sportsLiveStatus).toBeUndefined()
  expect(publishSportsLiveScore).toHaveBeenCalledTimes(2)
})

it('closes a funded market on an explicit cancellation before its scheduled kickoff', async () => {
  now = Date.parse(kickoff) - 24 * 3600_000
  const id = await market()
  wire = [
    {
      ...final,
      status_state: 'canceled',
      home_team_score: null,
      visitor_team_score: null,
    },
  ]
  await nbaScores.pollNbaScores(pg, new Map())
  expect(await stored(id)).toMatchObject({
    sportsLiveStatus: 'CANCELLED',
    closeTime: now,
  })
})

it('resolves N/A a day after the scheduled start when no usable final arrives, and follows a dated reschedule', async () => {
  await db.exec('update sports_score_polling set interval_seconds=0')
  const start = Date.parse(kickoff)
  const postponed = await market({ sportsEventId: 'bdl:nba:110' })
  const tied = await market({ sportsEventId: 'bdl:nba:111' })
  const moved = await market({ sportsEventId: 'bdl:nba:112' })
  const later = new Date(start + 3 * 86_400_000).toISOString()
  wire = [
    {
      ...final,
      id: 110,
      status: 'Postponed',
      status_state: 'postponed',
      home_team_score: null,
      visitor_team_score: null,
    },
    { ...final, id: 111, visitor_team_score: final.home_team_score },
  ]
  // The moved game leaves its original slate; the poller reads it by ID.
  detail = {
    ...final,
    id: 112,
    status: 'Postponed',
    status_state: 'postponed',
    date: later.slice(0, 10),
    datetime: later,
    home_team_score: null,
    visitor_team_score: null,
  }
  now = start + 86_400_000 - 1
  await nbaScores.pollNbaScores(pg, new Map())
  for (const id of [postponed, tied])
    expect((await stored(id)).sportsLiveStatus).toBeUndefined()
  expect((await stored(moved)).sportsStartTimestamp).toBe(later)
  now = start + 86_400_000
  await nbaScores.pollNbaScores(pg, new Map())
  for (const id of [postponed, tied])
    expect(await stored(id)).toMatchObject({
      sportsLiveStatus: 'CANCELLED',
      sportsFinalObservation: expect.objectContaining({
        sportsLiveStatus: 'CANCELLED',
        sportsHomeScore: null,
        sportsAwayScore: null,
      }),
    })
  expect((await stored(moved)).sportsLiveStatus).not.toBe('CANCELLED')
})

it('waits for a rescheduled date without a time, and resolves a game stuck in progress after three days', async () => {
  await db.exec('update sports_score_polling set interval_seconds=0')
  const start = Date.parse(kickoff)
  const stuck = await market({ sportsEventId: 'bdl:nba:114' })
  const undated = await market({ sportsEventId: 'bdl:nba:113' })
  const day = 86_400_000
  const laterDay = new Date(start + 10 * day).toISOString().slice(0, 10)
  wire = [{ ...final, id: 114, status: '3rd Qtr', status_state: 'in_progress' }]
  // The new date is published before the new time.
  detail = {
    ...final,
    id: 113,
    status: 'Postponed',
    status_state: 'postponed',
    date: laterDay,
    datetime: null,
    home_team_score: null,
    visitor_team_score: null,
  }
  now = start + day
  await nbaScores.pollNbaScores(pg, new Map())
  for (const id of [stuck, undated])
    expect((await stored(id)).sportsLiveStatus).not.toBe('CANCELLED')
  now = start + 3 * day
  await nbaScores.pollNbaScores(pg, new Map())
  expect((await stored(stuck)).sportsLiveStatus).toBe('CANCELLED')
  expect((await stored(undated)).sportsLiveStatus).not.toBe('CANCELLED')
})

async function settledMarket() {
  const id = await market({ sportsFundedAnswerIds: ['visitors', 'hosts'] })
  wire = [final]
  now = Date.parse('2026-11-21T20:46:05.674Z')
  await nbaScores.pollNbaScores(pg, new Map())
  await db.query(
    "update contracts set resolution='hosts',data=data||$1::jsonb where id=$2",
    [JSON.stringify({ isResolved: true, resolutionTime: now }), id]
  )
  await db.query(
    'insert into contract_edits(contract_id,idempotency_key) values($1,$2)',
    [id, 'resolution:market:' + now]
  )
  detail = final
  return id
}

it('watches through the inclusive 72-hour boundary, keeps the original clock and persists a correction for a late settlement worker', async () => {
  const id = await settledMarket()
  const resolution = now
  await db.exec('update sports_competition_switches set enabled=false')
  now += 1800_000
  await nbaScores.pollNbaScores(pg, new Map())
  expect((await stored(id)).sportsCorrectionObservation).toBeUndefined()
  expect((await stored(id)).sportsFirstResolutionTime).toBe(resolution)
  await db.query('update contracts set data=data||$1::jsonb where id=$2', [
    JSON.stringify({ resolutionTime: now }),
    id,
  ])
  now = resolution + 72 * 3600_000
  detail = { ...final, visitor_team_score: 135 }
  await nbaScores.pollNbaScores(pg, new Map())
  const corrected = await stored(id)
  expect(corrected.sportsCorrectionObservation).toMatchObject({
    sportsAwayScore: 135,
    sportsHomeScore: 132,
    sportsLiveUpdatedTime: now,
  })
  expect(corrected.sportsFinalObservation).toMatchObject({
    sportsAwayScore: 129,
  })
  now++
  wire = [final]
  await nbaScores.pollNbaScores(pg, new Map())
  expect(await stored(id)).toEqual(corrected)
  expect(requests).toHaveLength(3)
})

it('requires an explicit published withdrawal and ignores a stale live, scheduled or missing canonical result', async () => {
  const id = await settledMarket()
  const poll = async () => {
    now += 1800_000
    await nbaScores.pollNbaScores(pg, new Map())
  }
  wire = []
  detail = null
  await poll()
  expect(requests[requests.length - 1]?.pathname).toBe('/nba/v1/games/21718156')
  expect((await stored(id)).sportsCorrectionObservation).toBeUndefined()
  wire = [{ ...final, status_state: 'unknown' }]
  await poll()
  expect((await stored(id)).sportsCorrectionObservation).toBeUndefined()
  wire = [live]
  detail = { ...final, id: 12345, visitor_team_score: 150 }
  await poll()
  expect((await stored(id)).sportsCorrectionObservation).toBeUndefined()
  for (const state of ['in_progress', 'scheduled', 'postponed', 'suspended']) {
    detail = { ...live, status_state: state }
    await poll()
    expect((await stored(id)).sportsCorrectionObservation).toBeUndefined()
  }
  detail = { ...live, status_state: 'withdrawn' }
  await poll()
  expect((await stored(id)).sportsCorrectionObservation).toMatchObject({
    sportsLiveStatus: 'CANCELLED',
    sportsAwayScore: null,
  })
  detail = { ...final, visitor_team_score: 140 }
  await poll()
  expect((await stored(id)).sportsCorrectionObservation).toMatchObject({
    sportsLiveStatus: 'FINISHED',
    sportsAwayScore: 140,
  })
})

it('follows the same funded event by its canonical ID across a postponement without reopening trading', async () => {
  const id = await market()
  now = Date.parse(kickoff) + 7 * 24 * 3600_000
  wire = []
  const newStart = now + 3600_000
  detail = {
    ...live,
    date: new Date(newStart).toISOString().slice(0, 10),
    datetime: new Date(newStart).toISOString(),
    status_state: 'scheduled',
  }
  await nbaScores.pollNbaScores(pg, new Map())
  expect(requests[requests.length - 1]?.pathname).toBe('/nba/v1/games/21718156')
  expect((await stored(id)).sportsStartTimestamp).toBe(
    new Date(newStart).toISOString()
  )
  expect((await stored(id)).closeTime).toBeUndefined()
  now = newStart + 4 * 3600_000
  detail = { ...final, date: detail.date, datetime: detail.datetime }
  await nbaScores.pollNbaScores(pg, new Map())
  expect((await stored(id)).sportsFinalObservation).toMatchObject({
    sportsHomeScore: 132,
    sportsAwayScore: 129,
    sportsEventId: 'bdl:nba:21718156',
  })
  expect(Number((await stored(id)).closeTime)).toBeLessThan(now)
})

it('never takes a paid result from a live sibling, rebinding, or an unproven first payout', async () => {
  const paid = await settledMarket()
  const attempts: nbaScores.NbaPollAttempts = new Map()
  const before = now
  const sibling = await market()
  wire = [live]
  detail = final
  await nbaScores.pollNbaScores(pg, attempts)
  now += 60_000
  await nbaScores.pollNbaScores(pg, attempts)
  expect((await stored(paid)).sportsCorrectionObservation).toBeUndefined()
  await db.query(
    'update contracts set data = data || $1::jsonb where id = $2',
    [
      JSON.stringify({ sportsEventId: 'bdl:nba:999', resolutionTime: now }),
      paid,
    ]
  )
  detail = { ...final, id: 999, visitor_team_score: 140 }
  now = before + 3600_000
  await nbaScores.pollNbaScores(pg, new Map())
  expect((await stored(paid)).sportsCorrectionObservation).toBeUndefined()
  await db.query(
    "update contracts set data = (data - 'sportsFirstResolutionTime') || $1::jsonb where id=$2",
    [JSON.stringify({ sportsEventId: 'bdl:nba:21718156' }), paid]
  )
  await db.query('delete from contract_edits where contract_id=$1', [paid])
  detail = { ...final, visitor_team_score: 145 }
  await nbaScores.pollNbaScores(pg, new Map())
  expect((await stored(paid)).sportsCorrectionObservation).toBeUndefined()
  expect((await stored(sibling)).sportsCorrectionObservation).toBeUndefined()
})

it('uses the very first immutable market edit even when re-resolved before the first poll', async () => {
  const paid = await settledMarket()
  const original = now
  await db.query(
    "update contract_edits set idempotency_key='undone:19:' || idempotency_key where contract_id=$1",
    [paid]
  )
  now += 71 * 3600_000
  await db.query(
    'insert into contract_edits(contract_id,idempotency_key) values($1,$2)',
    [paid, 'resolution:market:' + now]
  )
  await db.query('update contracts set data=data||$1::jsonb where id=$2', [
    JSON.stringify({ resolutionTime: now }),
    paid,
  ])
  await db.query('update contracts set data=data||$1::jsonb where id=$2', [
    JSON.stringify({ sportsFirstResolutionTime: now, resolutionTime: now }),
    paid,
  ])
  now += 2 * 3600_000
  detail = { ...final, visitor_team_score: 140 }
  await nbaScores.pollNbaScores(pg, new Map())
  expect((await stored(paid)).sportsCorrectionObservation).toBeUndefined()
  expect(now - original).toBe(73 * 3600_000)
})

it('receives the new official result while a previous correction has clawed back the payout', async () => {
  const paid = await settledMarket()
  const journal = { id: 'correction-1', step: 'clawed-back' }
  await db.query(
    "update contracts set resolution=null, data=(data - 'resolutionTime') || $1::jsonb where id=$2",
    [
      JSON.stringify({
        sportsFirstResolutionTime: now,
        isResolved: false,
        sportsPendingCorrection: journal,
      }),
      paid,
    ]
  )
  now += 600_000
  detail = { ...final, visitor_team_score: 150 }
  await nbaScores.pollNbaScores(pg, new Map())
  expect(await stored(paid)).toMatchObject({
    sportsCorrectionObservation: { sportsAwayScore: 150 },
    sportsPendingCorrection: journal,
  })
})

it('protects unfunded markets and checks the paid event again near the deadline with a warm scheduler cache', async () => {
  const id = await settledMarket()
  const first = now
  const unbacked = await market({ sportsFundedAnswerIds: null })
  const mismatched = await market({ sportsEntrantIds: [17, 24] })
  const attempts: nbaScores.NbaPollAttempts = new Map()
  now = first + 72 * 3600_000 - 20 * 60_000
  await nbaScores.pollNbaScores(pg, attempts)
  now += 10 * 60_000
  detail = { ...final, visitor_team_score: 141 }
  await nbaScores.pollNbaScores(pg, attempts)
  expect((await stored(id)).sportsCorrectionObservation).toMatchObject({
    sportsAwayScore: 141,
  })
  for (const excluded of [unbacked, mismatched])
    expect((await stored(excluded)).sportsLiveStatus).toBeUndefined()
})

it('closes immediately with the true kickoff if a moved-earlier game is first seen final', async () => {
  now = Date.parse(kickoff) - 3600_000
  const id = await market()
  const moved = new Date(now - 3 * 3600_000).toISOString()
  wire = [{ ...final, datetime: moved }]
  await nbaScores.pollNbaScores(pg, new Map())
  expect(await stored(id)).toMatchObject({
    sportsStartTimestamp: moved,
    closeTime: now,
    sportsFinalObservation: {
      sportsStartTimestamp: moved,
      sportsLiveUpdatedTime: now,
      sportsLiveStatus: 'FINISHED',
    },
  })
})

it('requires both funded team IDs and names to agree on a paid correction', async () => {
  const id = await settledMarket()
  now += 3600_000
  detail = {
    ...final,
    home_team: { ...(final.home_team as Row), full_name: 'Milwaukee Bucks' },
    visitor_team: {
      ...(final.visitor_team as Row),
      full_name: 'Philadelphia 76ers',
    },
    visitor_team_score: 150,
  }
  await nbaScores.pollNbaScores(pg, new Map())
  expect((await stored(id)).sportsCorrectionObservation).toBeUndefined()
  now += 3600_000
  detail = { ...final, visitor_team_score: 150 }
  await nbaScores.pollNbaScores(pg, new Map())
  expect((await stored(id)).sportsCorrectionObservation).toMatchObject({
    sportsAwayScore: 150,
  })
})

it('keeps a concurrently written score and rejects another copy of the same receipt', async () => {
  const id = await market()
  beforeResponse = async () => {
    const newer = {
      sportsHomeScore: 12,
      sportsAwayScore: 18,
      sportsLiveStatus: 'IN_PLAY',
      sportsLiveUpdatedTime: now + 1,
    }
    await db.query('update contracts set data=data || $1::jsonb where id=$2', [
      JSON.stringify(newer),
      id,
    ])
    now += 2
  }
  await resolveOddsSportsMarkets()
  expect(await stored(id)).toMatchObject({
    sportsHomeScore: 12,
    sportsAwayScore: 18,
  })
  expect(publishSportsLiveScore).not.toHaveBeenCalled()
  beforeResponse = async () => {
    await db.query('update contracts set data=data || $1::jsonb where id=$2', [
      JSON.stringify({ sportsLiveUpdatedTime: now }),
      id,
    ])
  }
  now += 60_000
  await resolveOddsSportsMarkets()
  expect(publishSportsLiveScore).not.toHaveBeenCalled()
  expect(await stored(id)).toMatchObject({
    sportsHomeScore: 12,
    sportsAwayScore: 18,
  })
})

it('orients the recorded Detroit final by provider IDs independently of answer order and calendar eligibility', async () => {
  wire = [fixture('final')]
  const date = String(wire[0].date)
  const client = makeClient({
    role: 'recorder',
    key: 'offline-test',
    transport: async () => new Response(JSON.stringify({ data: wire })),
  })
  const [game] = await fetchMajorGames(
    client,
    'nba',
    date,
    date,
    new Set([21717855])
  )
  expect(nbaScorePatch({ home: '9', away: '2' }, game, now)).toMatchObject({
    sportsHomeScore: 121,
    sportsAwayScore: 113,
    sportsLiveStatus: 'FINISHED',
  })
})

it('continues the next native score tick while a previous settlement is still delivering notifications', async () => {
  now = Date.parse('2026-11-23T18:19:40Z')
  wire = [{ ...live, date: '2026-11-23', datetime: '2026-11-23T18:00:00Z' }]
  const id = await market({ sportsStartTimestamp: '2026-11-23T18:00:00.000Z' })
  await db.query('update contracts set close_time=$1 where id=$2', [
    new Date(now + 3 * 3_600_000),
    id,
  ])
  let complete!: (cursor: string) => void
  const pending = new Promise<string>((resolve) => {
    complete = resolve
  })
  jest.mocked(settlePendingNbaGames).mockReturnValueOnce(pending)
  try {
    await resolveOddsSportsMarkets()
    expect(settlePendingNbaGames).toHaveBeenCalledTimes(1)
    now += 61_000
    wire = [{ ...wire[0], home_team_score: 42 }]
    await resolveOddsSportsMarkets()
    expect((await stored(id)).sportsHomeScore).toBe(42)
    expect(settlePendingNbaGames).toHaveBeenCalledTimes(1)
  } finally {
    complete('')
  }
})

it('gets a fresh canonical read after a manual unresolve even when the official result is unchanged', async () => {
  const id = await settledMarket()
  const original = now
  now += 36 * 3600_000
  await db.query(
    "update contracts set resolution=null, data=(data - 'resolutionTime')||$1::jsonb where id=$2",
    [JSON.stringify({ isResolved: false, lastUpdatedTime: now }), id]
  )
  await db.query(
    "update contract_edits set idempotency_key='undone:1:'||idempotency_key where contract_id=$1",
    [id]
  )
  now += 100
  await nbaScores.pollNbaScores(pg, new Map())
  expect((await stored(id)).sportsCorrectionObservation).toMatchObject({
    sportsHomeScore: 132,
    sportsAwayScore: 129,
    sportsLiveUpdatedTime: now,
  })
  expect((await stored(id)).sportsFirstResolutionTime).toBe(original)
  const count = requests.length
  now = original + 72 * 3600_000 + 1
  await nbaScores.pollNbaScores(pg, new Map())
  expect(requests.length).toBe(count)
})

it('polls a funded domestic draw with live updates off, then follows the same event and shares after payout', async () => {
  const [, draw] = (
    JSON.parse(
      readFileSync(
        join(
          __dirname,
          '../../test/fixtures/bdl/epl/matches__recorded-regulation.json'
        ),
        'utf8'
      )
    ) as { data: Row[] }
  ).data
  const iso = '2026-11-21T18:00:00.000Z'
  now = Date.parse(iso) + 3 * 3_600_000
  const id = await market({
    sportsLeagueKey: 'epl',
    sportsEventId: 'bdl:epl:3818207',
    sportsCompetitionId: 'epl-2026-27',
    sportsCompetitionPhase: 'Season (BDL)',
    sportsStartTimestamp: iso,
    sportsHomeTeam: 'Everton',
    sportsAwayTeam: 'Manchester United',
    sportsHomeTeamId: '9',
    sportsAwayTeamId: '14',
    sportsFundedAnswerIds: ['everton', 'man-utd', 'draw'],
    sportsEntrantIds: [9, 14, null],
  })
  wire = [{ ...draw, date: iso }]
  await nbaScores.pollMajorScores(pg, new Map(), undefined, ['epl'])
  expect(requests.map((r) => r.pathname)).toEqual(['/epl/v2/matches'])
  expect(requests[0].searchParams.getAll('team_ids[]')).toEqual(['9'])
  expect(await stored(id)).toMatchObject({
    sportsHomeScore: 2,
    sportsAwayScore: 2,
    sportsLiveStatus: 'FINISHED',
    sportsFinalObservation: expect.objectContaining({
      sportsEventId: 'bdl:epl:3818207',
      sportsLeagueKey: 'epl',
    }),
  })
  await db.query(
    "update contracts set resolution='draw', data=data || $1::jsonb where id=$2",
    [JSON.stringify({ isResolved: true, resolutionTime: now }), id]
  )
  await db.query(
    'insert into contract_edits(contract_id,idempotency_key) values ($1,$2)',
    [id, 'resolution:market:' + now]
  )
  now += 36 * 3_600_000
  wire = [{ ...draw, date: iso, home_score: 3 }]
  await nbaScores.pollMajorScores(pg, new Map(), undefined, ['epl'])
  expect(await stored(id)).toMatchObject({
    sportsCorrectionObservation: expect.objectContaining({
      sportsHomeScore: 3,
      sportsAwayScore: 2,
    }),
  })
  now += 37 * 3_600_000
  await nbaScores.pollMajorScores(pg, new Map(), undefined, ['epl'])
  expect(requests).toHaveLength(2)
})

it('checks funded college entrants separately for mismatched markets on the same game ID', async () => {
  const recorded = JSON.parse(
    readFileSync(
      join(
        __dirname,
        '../../test/fixtures/bdl/ncaab/games__recorded-championship-game.json'
      ),
      'utf8'
    )
  ) as { data: Row[] }
  detail = {
    ...recorded.data[0],
    season: 2026,
    date: '2027-03-17T22:40:00.000Z',
  }
  now = Date.parse('2027-03-18T02:00:00Z')
  const matchup = {
    sportsLeagueKey: 'ncaab',
    sportsEventId: 'bdl:ncaab:2798561',
    sportsCompetitionId: 'ncaab-tournament-2027',
    sportsStartTimestamp: '2027-03-17T22:40:00.000Z',
    sportsHomeTeam: 'Howard Bison',
    sportsHomeTeamId: '201',
    sportsAwayTeam: 'UMBC Retrievers',
    sportsAwayTeamId: '37',
    sportsEntrantIds: [201, 37],
    sportsFundedAnswerIds: ['home', 'away'],
  }
  const outdated = await market({
    ...matchup,
    sportsAwayTeamId: '27',
    sportsEntrantIds: [201, 27],
  })
  const correct = await market(matchup)
  await nbaScores.pollMajorScores(pg, new Map(), undefined, ['ncaab'])
  expect((await stored(outdated)).sportsFinalObservation).toBeUndefined()
  expect(await stored(correct)).toMatchObject({
    sportsHomeScore: 86,
    sportsAwayScore: 83,
    sportsFinalObservation: expect.objectContaining({
      sportsEventId: matchup.sportsEventId,
    }),
  })
})

it('damps a provider outage, and emails a refused key at once (Codex #12)', async () => {
  const warn = jest.spyOn(monitoringLog, 'warn')
  const error = jest.spyOn(monitoringLog, 'error')
  const readLines = (spy: jest.SpyInstance) =>
    spy.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('score read failed'))
  await market()
  wireStatus = 503
  await resolveOddsSportsMarkets()
  expect(readLines(warn)).toEqual([expect.stringContaining('HTTP 503')])
  expect(readLines(error)).toEqual([])
  wireStatus = 401
  now += 60_000
  await resolveOddsSportsMarkets()
  expect(readLines(error)).toEqual([
    expect.stringMatching(/HTTP 401: .*\(2 failures in a row over/),
  ])
})
