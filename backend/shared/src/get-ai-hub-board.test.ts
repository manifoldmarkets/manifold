import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import {
  AI_BOARD_HISTORY_CHUNK,
  buildAiBoard,
  resetAiBoardPastProbs,
} from 'api/get-ai-hub-board'
import {
  AI_BOARD_ITEMS,
  AI_BOARD_SET_IDS,
  AI_BOARD_SET_ITEMS,
  AiHubBoard,
  aiBoardBand,
  aiBoardFrameTimes,
  aiBoardHistoryAt,
  aiBoardViewAt,
} from 'common/ai-board'
import { AI_SERIES_CREATOR_IDS } from 'common/ai-hub'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'

jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))

jest.setTimeout(60_000)

// The columns the list reads, with the index its past prices are read from.
const SCHEMA = `
create function millis_to_ts(millis bigint) returns timestamptz
  language sql immutable as $$ select to_timestamp(millis / 1000.0) $$;

create table contracts (
  id text primary key, slug text, question text, creator_id text,
  data jsonb not null, created_time timestamptz, close_time timestamptz,
  resolution_time timestamptz, resolution text, visibility text,
  deleted boolean default false, token text default 'MANA',
  outcome_type text, mechanism text, unique_bettor_count int default 0
);
create table answers (
  id text primary key, contract_id text, text text, prob numeric,
  resolution text, resolution_time timestamptz, created_time timestamptz
);
create table contract_bets (
  bet_id text primary key, contract_id text not null, user_id text not null,
  answer_id text, created_time timestamptz not null, amount numeric,
  prob_before numeric, prob_after numeric, is_redemption boolean
);
create index contract_bets_historical_probs_non_redemption
  on contract_bets (contract_id, answer_id, created_time desc)
  include (prob_before, prob_after) where (not is_redemption);
`

const utc = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d)
const iso = (ms: number) => new Date(ms).toISOString()

// The middle of 6 December 2026: the slider runs January 2023 to December
// 2026, 48 months.
const NOW = utc(2026, 12, 6) + 12 * 60 * 60 * 1000
const TIMES = aiBoardFrameTimes(NOW)
// The slider's stop for the first of a month.
const frameOf = (year: number, month: number) => (year - 2023) * 12 + month - 1

const idOf = (key: string) => {
  const config = AI_BOARD_ITEMS.find((c) => c.key === key)
  if (!config) throw new Error(`no item ${key}`)
  return config.marketId
}
const answerOf = (key: string) => {
  const item = AI_BOARD_SET_ITEMS.find((i) => i.key === key)
  if (!item) throw new Error(`no set item ${key}`)
  return item.answer
}

const pgp = pgPromise()
let db: PGlite

type Statement = { sql: string; params: unknown[] }
// The statement that reads past prices, among the others a build sends.
const isProbeSql = (sql: string) => sql.includes('with ordinality as s(')
const isProbe = (s: Statement) => isProbeSql(s.sql)

// pg-promise formats the values as in production; PGlite runs the result.
// Every statement is noted so a test can see what a build asked for.
const clientOf = (statements: Statement[]) =>
  ({
    manyOrNone: async (sql: string, params: unknown[]) => {
      statements.push({ sql, params })
      return (await db.query(pgp.as.format(sql, params))).rows
    },
  } as unknown as SupabaseDirectClient)

const insert = (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row)
  return db.query(
    pgp.as.format(`insert into ${table} (${cols.join(', ')}) values ($1:csv)`, [
      cols.map((c) => row[c]),
    ])
  )
}

let betCount = 0
const bet = (row: {
  contractId: string
  answerId?: string
  time: number
  probAfter: number
  probBefore?: number
  userId?: string
  amount?: number
  redemption?: boolean
}) =>
  insert('contract_bets', {
    bet_id: `bet${++betCount}`,
    contract_id: row.contractId,
    user_id: row.userId ?? 'someone',
    answer_id: row.answerId ?? null,
    created_time: iso(row.time),
    amount: row.amount ?? 10,
    prob_before: row.probBefore ?? 0.5,
    prob_after: row.probAfter,
    is_redemption: row.redemption ?? false,
  })

const market = (row: {
  id: string
  created: number
  traders: number
  prob?: number
  opening?: number
  resolution?: string
  resolved?: number
  visibility?: string
  set?: boolean
}) =>
  insert('contracts', {
    id: row.id,
    slug: `slug-${row.id}`,
    question: `Question ${row.id}?`,
    creator_id: row.set ? AI_SERIES_CREATOR_IDS[0] : 'a-user',
    data: {
      creatorUsername: row.set ? 'ManifoldAI' : 'auser',
      ...(row.prob === undefined ? {} : { prob: row.prob }),
      ...(row.opening === undefined ? {} : { initialProbability: row.opening }),
      ...(row.set ? { shouldAnswersSumToOne: false } : {}),
    },
    created_time: iso(row.created),
    close_time: iso(utc(2031, 1, 1)),
    resolution_time: row.resolved === undefined ? null : iso(row.resolved),
    resolution: row.resolution ?? null,
    visibility: row.visibility ?? 'public',
    outcome_type: row.set ? 'MULTIPLE_CHOICE' : 'BINARY',
    mechanism: row.set ? 'cpmm-multi-2' : 'cpmm-1',
    unique_bettor_count: row.traders,
  })

const itemOf = (board: AiHubBoard, key: string) =>
  board.items.find((i) => i.key === key)

const DONE = idOf('imo-gold')
const OPEN = idOf('agi-2030')
const THIN = idOf('nobel')
const HIDDEN = idOf('p-vs-np')
const THIN_DONE = idOf('riemann')
const SET = AI_BOARD_SET_IDS.medicine
const SET_2 = AI_BOARD_SET_IDS.science

beforeAll(async () => {
  db = new PGlite()
  await db.exec(SCHEMA)

  // Opened in March 2023 at 30%, traded twice, and done in July 2025.
  await market({
    id: DONE,
    created: utc(2023, 3, 15),
    traders: 500,
    opening: 0.3,
    resolution: 'YES',
    resolved: utc(2025, 7, 21),
  })
  await bet({ contractId: DONE, time: utc(2023, 5, 10), probAfter: 0.4 })
  await bet({ contractId: DONE, time: utc(2024, 12, 20), probAfter: 0.69 })
  // A payout row is not a trade: its price must never be read.
  await bet({
    contractId: DONE,
    time: utc(2025, 1, 5),
    probAfter: 0.01,
    redemption: true,
  })

  // Older than the slider, and still open.
  await market({
    id: OPEN,
    created: utc(2022, 6, 1),
    traders: 2000,
    prob: 0.21,
    opening: 0.5,
  })
  await bet({ contractId: OPEN, time: utc(2022, 12, 30), probAfter: 0.35 })
  await bet({ contractId: OPEN, time: utc(2026, 11, 15), probAfter: 0.2 })

  // Too few traders for odds, and one that is not public.
  await market({ id: THIN, created: utc(2024, 1, 5), traders: 10, prob: 0.9 })
  await bet({ contractId: THIN, time: utc(2024, 2, 5), probAfter: 0.9 })
  await market({
    id: HIDDEN,
    created: utc(2024, 1, 5),
    traders: 80,
    prob: 0.02,
    visibility: 'unlisted',
  })

  // A set, opened by the house account in November 2026.
  await market({ id: SET, created: utc(2026, 11, 10), traders: 20, set: true })
  for (const [id, text, prob] of [
    ['dogs', answerOf('dog-longevity'), 0.6],
    ['teeth', answerOf('regrow-teeth'), 0.1],
    ['other', 'Something the list does not have', 0.5],
  ] as const)
    await insert('answers', { id, contract_id: SET, text, prob })
  // Five people have traded the first answer.
  await bet({
    contractId: SET,
    answerId: 'dogs',
    userId: 'u1',
    time: utc(2026, 11, 20),
    probAfter: 0.62,
  })
  for (const userId of ['u2', 'u3', 'u4', 'u5'])
    await bet({
      contractId: SET,
      answerId: 'dogs',
      userId,
      time: utc(2026, 12, 3),
      probAfter: 0.6,
    })
  // Four have traded the second. A payout and an unfilled order are not
  // trades, so the people behind them don't count.
  for (const userId of ['u1', 'u2', 'u3', 'u4'])
    await bet({
      contractId: SET,
      answerId: 'teeth',
      userId,
      time: utc(2026, 11, 21),
      probAfter: 0.1,
    })
  await bet({
    contractId: SET,
    answerId: 'teeth',
    userId: 'u6',
    time: utc(2026, 11, 22),
    probAfter: 0.1,
    redemption: true,
  })
  await bet({
    contractId: SET,
    answerId: 'teeth',
    userId: 'u7',
    time: utc(2026, 11, 23),
    probAfter: 0.1,
    amount: 0,
  })
  await bet({
    contractId: SET,
    answerId: 'other',
    userId: 'u8',
    time: utc(2026, 11, 24),
    probAfter: 0.5,
  })

  // Resolved YES with three traders: done, but its price was never a forecast.
  await market({
    id: THIN_DONE,
    created: utc(2024, 3, 5),
    traders: 3,
    opening: 0.5,
    resolution: 'YES',
    resolved: utc(2026, 9, 9),
  })
  await bet({ contractId: THIN_DONE, time: utc(2024, 4, 5), probAfter: 0.8 })

  // A second set, opened in October 2026.
  await market({
    id: SET_2,
    created: utc(2026, 10, 15),
    traders: 30,
    set: true,
  })
  await insert('answers', {
    id: 'scrolls',
    contract_id: SET_2,
    text: answerOf('herculaneum-scrolls'),
    prob: 0.4,
  })
  await insert('answers', {
    id: 'fusion',
    contract_id: SET_2,
    text: answerOf('fusion-grid'),
    prob: 1,
    resolution: 'YES',
    resolution_time: iso(utc(2026, 11, 25)),
  })
  // The first answer opened at 25% and nobody traded it until 5 November.
  await bet({
    contractId: SET_2,
    answerId: 'scrolls',
    userId: 'u1',
    time: utc(2026, 11, 5),
    probBefore: 0.25,
    probAfter: 0.33,
  })
  for (const userId of ['u2', 'u3', 'u4', 'u5'])
    await bet({
      contractId: SET_2,
      answerId: 'scrolls',
      userId,
      time: utc(2026, 12, 2),
      probBefore: 0.33,
      probAfter: 0.4,
    })
  // A third answer was added to the set on 10 November, at 25%, and first
  // traded on 2 December.
  await insert('answers', {
    id: 'mouse',
    contract_id: SET_2,
    text: answerOf('mouse-connectome'),
    prob: 0.3,
    created_time: iso(utc(2026, 11, 10)),
  })
  await bet({
    contractId: SET_2,
    answerId: 'mouse',
    userId: 'u1',
    time: utc(2026, 12, 2),
    probBefore: 0.25,
    probAfter: 0.28,
  })
  for (const userId of ['u2', 'u3', 'u4', 'u5'])
    await bet({
      contractId: SET_2,
      answerId: 'mouse',
      userId,
      time: utc(2026, 12, 3),
      probBefore: 0.28,
      probAfter: 0.3,
    })
  // The second resolved YES with four traders.
  for (const userId of ['u1', 'u2', 'u3', 'u4'])
    await bet({
      contractId: SET_2,
      answerId: 'fusion',
      userId,
      time: utc(2026, 11, 12),
      probAfter: 0.3,
    })
})

afterAll(async () => {
  await db.close()
})

beforeEach(() => {
  resetAiBoardPastProbs()
  jest.mocked(log.error).mockClear()
})

describe('buildAiBoard on a database', () => {
  it('lists each market that can be shown, with the months the slider stops at', async () => {
    const board = await buildAiBoard(clientOf([]), NOW)
    expect(board.times).toEqual(TIMES)
    expect(board.times).toHaveLength(48)
    expect(board.items.map((i) => i.key)).toEqual([
      'imo-gold',
      'nobel',
      'riemann',
      'agi-2030',
      'dog-longevity',
      'regrow-teeth',
      'herculaneum-scrolls',
      'fusion-grid',
      'mouse-connectome',
    ])
    // Not public: left off.
    expect(itemOf(board, 'p-vs-np')).toBeUndefined()
  })

  it('reads a yes/no market’s price at the start of every month', async () => {
    const board = await buildAiBoard(clientOf([]), NOW)

    const done = itemOf(board, 'imo-gold')
    expect(done?.status).toBe('done')
    expect(done?.resolvedTime).toBe(utc(2025, 7, 21))
    const at = (frame: number) => aiBoardHistoryAt(done?.history, frame)
    // Not open yet on 1 March 2023.
    expect(at(frameOf(2023, 3))).toBeUndefined()
    // Open and untraded: the price it opened at.
    expect(at(frameOf(2023, 4))).toBe(0.3)
    expect(at(frameOf(2023, 5))).toBe(0.3)
    // The last trade at or before the first of the month.
    expect(at(frameOf(2023, 6))).toBe(0.4)
    expect(at(frameOf(2024, 12))).toBe(0.4)
    // The payout row of 5 January 2025 is not a price.
    expect(at(frameOf(2025, 1))).toBe(0.69)
    expect(at(frameOf(2025, 7))).toBe(0.69)
    // Done by 1 August 2025: no odds from then on.
    expect(at(frameOf(2025, 8))).toBeUndefined()
    expect(done?.history).toHaveLength(2 * 48)

    const open = itemOf(board, 'agi-2030')
    expect(open?.status).toBe('open')
    expect(open?.prob).toBe(0.21)
    // A trade from before the slider starts still prices its first month.
    expect(aiBoardHistoryAt(open?.history, 0)).toBe(0.35)
    expect(aiBoardHistoryAt(open?.history, frameOf(2026, 11))).toBe(0.35)
    expect(aiBoardHistoryAt(open?.history, frameOf(2026, 12))).toBe(0.2)
  })

  it('shows no odds, past or present, for a market with too few traders', async () => {
    const statements: Statement[] = []
    const board = await buildAiBoard(clientOf(statements), NOW)
    const thin = itemOf(board, 'nobel')
    expect(thin?.status).toBe('waiting')
    expect(thin?.prob).toBeUndefined()
    expect(thin?.history).toBeUndefined()
    // And its past prices are never asked for.
    const probed = statements.filter(isProbe).flatMap((s) => s.params[0])
    expect(probed).toEqual(expect.arrayContaining([DONE, OPEN, SET]))
    expect(probed).not.toContain(THIN)
    expect(probed).not.toContain(HIDDEN)
  })

  it('reads an item of a set from its own answer', async () => {
    const board = await buildAiBoard(clientOf([]), NOW)

    const dogs = itemOf(board, 'dog-longevity')
    expect(dogs).toMatchObject({
      status: 'open',
      prob: 0.6,
      contractId: SET,
      answerId: 'dogs',
      answerText: answerOf('dog-longevity'),
      traders: 20,
      creatorUsername: 'ManifoldAI',
    })
    // The answer's own trades, not its neighbours'.
    expect(aiBoardHistoryAt(dogs?.history, frameOf(2026, 12))).toBe(0.62)
    // The market opened on 10 November 2026: before that it was not asked.
    expect(aiBoardHistoryAt(dogs?.history, frameOf(2026, 11))).toBeUndefined()
    if (!dogs) throw new Error('no item')
    expect(
      aiBoardBand(aiBoardViewAt(dogs, board.times, frameOf(2026, 11)))
    ).toBe('unasked')
    expect(
      aiBoardBand(aiBoardViewAt(dogs, board.times, frameOf(2026, 12)))
    ).toBe('tossup')

    // Four traders on the answer is one short: listed, with no odds.
    const teeth = itemOf(board, 'regrow-teeth')
    expect(teeth?.status).toBe('waiting')
    expect(teeth?.answerId).toBe('teeth')
    expect(teeth?.history).toBeUndefined()
    // An answer the list does not name is not an item.
    expect(board.items.some((i) => i.answerId === 'other')).toBe(false)
  })

  it('stands an answer at its opening price until its first trade', async () => {
    const board = await buildAiBoard(clientOf([]), NOW)
    const scrolls = itemOf(board, 'herculaneum-scrolls')
    expect(scrolls).toMatchObject({ status: 'open', prob: 0.4 })
    // Not asked on 1 October: the market opened on the 15th.
    expect(
      aiBoardHistoryAt(scrolls?.history, frameOf(2026, 10))
    ).toBeUndefined()
    // Open and untraded on 1 November: the 25% it opened at.
    expect(aiBoardHistoryAt(scrolls?.history, frameOf(2026, 11))).toBe(0.25)
    // Then the first trade's price.
    expect(aiBoardHistoryAt(scrolls?.history, frameOf(2026, 12))).toBe(0.33)
    if (!scrolls) throw new Error('no item')
    expect(
      aiBoardBand(aiBoardViewAt(scrolls, board.times, frameOf(2026, 11)))
    ).toBe('longshot')
  })

  it('does not show an answer added later in the months before it was added', async () => {
    const board = await buildAiBoard(clientOf([]), NOW)
    const mouse = itemOf(board, 'mouse-connectome')
    expect(mouse).toMatchObject({
      status: 'open',
      prob: 0.3,
      answerId: 'mouse',
    })
    // It is as old as the answer, not as the market it was added to.
    expect(mouse?.createdTime).toBe(utc(2026, 11, 10))
    if (!mouse) throw new Error('no item')
    const bandAt = (month: number) =>
      aiBoardBand(aiBoardViewAt(mouse, board.times, frameOf(2026, month)))

    // 1 November: the market was open, but this answer was not there yet.
    expect(aiBoardHistoryAt(mouse.history, frameOf(2026, 11))).toBeUndefined()
    expect(bandAt(11)).toBe('unasked')
    expect(bandAt(10)).toBe('unasked')
    // 1 December: added and not traded yet, so the 25% it opened at.
    expect(aiBoardHistoryAt(mouse.history, frameOf(2026, 12))).toBe(0.25)
    expect(bandAt(12)).toBe('longshot')

    // An answer there from the start still dates from the market's opening.
    expect(itemOf(board, 'herculaneum-scrolls')?.createdTime).toBe(
      utc(2026, 10, 15)
    )
  })

  it('shows no past odds for a thin market after it resolves, only how it ended', async () => {
    const statements: Statement[] = []
    const board = await buildAiBoard(clientOf(statements), NOW)

    // A yes/no market with three traders, resolved YES.
    const thin = itemOf(board, 'riemann')
    expect(thin?.status).toBe('done')
    expect(thin?.resolvedTime).toBe(utc(2026, 9, 9))
    expect(thin?.history).toBeUndefined()
    // One answer of a set with four traders, resolved YES.
    const fusion = itemOf(board, 'fusion-grid')
    expect(fusion?.status).toBe('done')
    expect(fusion?.history).toBeUndefined()

    // Neither's past is asked for.
    const probes = statements.filter(isProbe)
    expect(probes.flatMap((s) => s.params[0])).not.toContain(THIN_DONE)
    expect(probes.flatMap((s) => s.params[2] ?? [])).not.toContain('fusion')
    expect(probes.flatMap((s) => s.params[2] ?? [])).toContain('scrolls')

    // Wound back to before they resolved, they have no odds; after, they
    // are done.
    if (!thin || !fusion) throw new Error('no item')
    const bandAt = (item: typeof thin, year: number, month: number) =>
      aiBoardBand(aiBoardViewAt(item, board.times, frameOf(year, month)))
    expect(bandAt(thin, 2024, 3)).toBe('unasked')
    expect(bandAt(thin, 2025, 1)).toBe('waiting')
    expect(bandAt(thin, 2026, 10)).toBe('done')
    expect(bandAt(fusion, 2026, 11)).toBe('waiting')
    expect(bandAt(fusion, 2026, 12)).toBe('done')
  })

  it('reads the past once and keeps it', async () => {
    const first: Statement[] = []
    const board = await buildAiBoard(clientOf(first), NOW)
    expect(first.filter(isProbe).length).toBeGreaterThan(0)

    const second: Statement[] = []
    const again = await buildAiBoard(clientOf(second), NOW + 60_000)
    expect(second.filter(isProbe)).toHaveLength(0)
    // Today's odds are still read every time.
    expect(second.length).toBeGreaterThan(0)
    expect(again).toEqual(board)
  })

  it('reads only the new month when a month begins', async () => {
    const board = await buildAiBoard(clientOf([]), NOW)

    const statements: Statement[] = []
    const january = utc(2027, 1, 2)
    const next = await buildAiBoard(clientOf(statements), january)
    const probes = statements.filter(isProbe)
    expect(probes.length).toBeGreaterThan(0)
    for (const probe of probes)
      expect(probe.params[1]).toEqual([utc(2027, 1, 1)])
    expect(next.times).toHaveLength(49)
    // The months already read are unchanged, and the new one is added.
    const before = itemOf(board, 'agi-2030')?.history ?? ''
    const after = itemOf(next, 'agi-2030')?.history ?? ''
    expect(after.slice(0, 2 * 48)).toBe(before)
    expect(aiBoardHistoryAt(after, 48)).toBe(0.2)
  })
})

// ---------------------------------------------------------------------------
// The loader, with a stand-in for the database
// ---------------------------------------------------------------------------

const PICKED = AI_BOARD_ITEMS.filter((c) => c.answer === undefined)

// Open yes/no markets for the first `count` picked items, as the contracts
// query returns them.
const openRows = (count: number) =>
  PICKED.slice(0, count).map((config) => ({
    id: config.marketId,
    slug: config.key,
    question: `${config.label}?`,
    creator_id: 'a-user',
    creator_username: 'auser',
    created_ms: utc(2022, 1, 1),
    close_ms: utc(2031, 1, 1),
    resolution_ms: null,
    resolution: null,
    visibility: 'public',
    deleted: false,
    token: 'MANA',
    outcome_type: 'BINARY',
    mechanism: 'cpmm-1',
    traders: 100,
    prob: 0.5,
    opening: 0.5,
    sums_to_one: null,
  }))

// One probe row per market per month asked for, all at 40%.
const probeRows = (params: unknown[]) => {
  const [ids, times] = params as [string[], number[]]
  return ids.flatMap((_, s) =>
    times.map((_, f) => ({ series: s + 1, frame: f + 1, prob: 0.4 }))
  )
}

describe('buildAiBoard when the past is slow or fails', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('goes out with today’s odds if the past takes too long, and has it next time', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    const flush = () => new Promise((resolve) => setImmediate(resolve))
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    const statements: Statement[] = []
    const pg = {
      manyOrNone: async (sql: string, params: unknown[]) => {
        statements.push({ sql, params })
        if (!isProbeSql(sql)) return openRows(2)
        await held
        return probeRows(params)
      },
    } as unknown as SupabaseDirectClient

    const building = buildAiBoard(pg, NOW)
    await flush()
    // Still waiting on the first probe.
    expect(statements.filter(isProbe)).toHaveLength(1)
    jest.advanceTimersByTime(4000)
    const board = await building
    expect(board.times).toEqual([])
    expect(board.items).toHaveLength(2)
    for (const item of board.items) {
      expect(item.status).toBe('open')
      expect(item.history).toBeUndefined()
    }

    // A second build while the first load is still running starts no other.
    const second = buildAiBoard(pg, NOW)
    await flush()
    jest.advanceTimersByTime(4000)
    expect((await second).times).toEqual([])
    expect(statements.filter(isProbe)).toHaveLength(1)

    // The load carries on, and the next build has every month.
    release()
    await flush()
    const later = await buildAiBoard(pg, NOW)
    expect(later.times).toEqual(TIMES)
    for (const item of later.items)
      expect(aiBoardHistoryAt(item.history, 47)).toBe(0.4)
    expect(statements.filter(isProbe)).toHaveLength(1)
  })

  it('asks for a few markets at a time, one statement after another', async () => {
    let running = 0
    let most = 0
    const sizes: number[] = []
    const pg = {
      manyOrNone: async (sql: string, params: unknown[]) => {
        if (!isProbeSql(sql)) return openRows(2 * AI_BOARD_HISTORY_CHUNK + 1)
        running++
        most = Math.max(most, running)
        sizes.push((params[0] as string[]).length)
        await new Promise((resolve) => setImmediate(resolve))
        running--
        return probeRows(params)
      },
    } as unknown as SupabaseDirectClient

    const board = await buildAiBoard(pg, NOW)
    expect(board.times).toEqual(TIMES)
    expect(sizes).toEqual([AI_BOARD_HISTORY_CHUNK, AI_BOARD_HISTORY_CHUNK, 1])
    expect(most).toBe(1)
    for (const item of board.items) expect(item.history).toHaveLength(2 * 48)
  })

  it('shows today’s odds when the past can’t be read, and waits five minutes to try again', async () => {
    let probes = 0
    let broken = true
    const pg = {
      manyOrNone: async (sql: string, params: unknown[]) => {
        if (!isProbeSql(sql)) return openRows(2)
        probes++
        if (broken) throw new Error('statement timeout')
        return probeRows(params)
      },
    } as unknown as SupabaseDirectClient

    const now = Date.now()
    const board = await buildAiBoard(pg, now)
    expect(board.times).toEqual([])
    expect(board.items).toHaveLength(2)
    expect(board.items.every((i) => i.history === undefined)).toBe(true)
    expect(probes).toBe(1)
    expect(log.error).toHaveBeenCalledWith(
      'get-ai-hub board: past prices failed',
      { error: 'statement timeout' }
    )

    // A minute later it does not try again, even though it would now work.
    broken = false
    expect((await buildAiBoard(pg, now + 60_000)).times).toEqual([])
    expect(probes).toBe(1)

    // After five minutes it does.
    const later = await buildAiBoard(pg, Date.now() + 6 * 60_000)
    expect(later.times.length).toBeGreaterThanOrEqual(48)
    expect(probes).toBe(2)
    expect(later.items.every((i) => i.history !== undefined)).toBe(true)
  })

  it('has no list where no market is listed', async () => {
    const pg = {
      manyOrNone: async () => [],
    } as unknown as SupabaseDirectClient
    const board = await buildAiBoard(pg, NOW)
    expect(board.items).toEqual([])
  })
})
