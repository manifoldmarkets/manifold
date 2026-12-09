// The main scheduler's daily send-ops-digest job
// (backend/scheduler/src/jobs/send-ops-digest.ts), with the database and
// email stubbed: nothing is sent anywhere.
jest.mock('shared/send-email', () => ({ sendTextEmail: jest.fn() }))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
let prod = false
jest.mock('shared/utils', () => ({
  isProd: () => prod,
  log: Object.assign(jest.fn(), {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
}))

import { sendOpsDigest } from 'scheduler/jobs/send-ops-digest'
import { sendTextEmail } from 'shared/send-email'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'
import { DIGEST_TAG, OPS_LOG_COUNTS_TAG } from './monitoring/log-counts'
import { opsDigestWindow } from './ops-digest'

const NOW = Date.parse('2026-12-06T20:30:04Z')
const row = {
  hour: '2026-12-06T10:00:00.000Z',
  service: 'scheduler-main',
  level: 'error',
  job: 'clean-old-notifications',
  label: '[clean-old-notifications]',
  count: 2,
  alerted_count: 1,
  first_at: '2026-12-06T10:00:00.000Z',
  last_at: '2026-12-06T10:30:00.000Z',
  sample: '[clean-old-notifications] Error during job execution.',
}

// `sentThrough`: the end of the hours the last digest that went out covered,
// and `oldest`: the oldest count's hour, as the database returns them (epoch
// ms), or null with none on record.
function database(
  read: () => Promise<unknown[]>,
  sentThrough: string | null = null,
  oldest: string | null = null
) {
  const manyOrNone = jest.fn((_sql: string, _params: unknown[]) => read())
  const oneOrNone = jest.fn(async (_sql: string, _params: unknown[]) => ({
    sent_through: sentThrough === null ? null : Date.parse(sentThrough),
    oldest: oldest === null ? null : Date.parse(oldest),
  }))
  const none = jest.fn().mockResolvedValue(undefined)
  const task = jest.fn(
    async (_opts: { tag: string }, work: (t: unknown) => unknown) =>
      work({ manyOrNone, oneOrNone, none })
  )
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue({ task } as unknown as ReturnType<
      typeof createSupabaseDirectClient
    >)
  return { manyOrNone, oneOrNone, none, task }
}
const inserts = (none: jest.Mock) =>
  none.mock.calls.filter((c) => String(c[0]).includes('insert into'))

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(Date, 'now').mockReturnValue(NOW)
  prod = false
})
afterEach(() => jest.restoreAllMocks())

it('emails the last 24 whole hours to the ops address on prod, then prunes', async () => {
  prod = true
  jest
    .mocked(sendTextEmail)
    .mockResolvedValue({} as Awaited<ReturnType<typeof sendTextEmail>>)
  const db = database(async () => [row], '2026-12-05T20:00:00.000Z')
  await sendOpsDigest()
  // Read where the last digest stopped, read the rows, record this one,
  // prune: all outside the log counting.
  expect(db.task.mock.calls.map((c) => c[0])).toEqual([
    { tag: OPS_LOG_COUNTS_TAG },
    { tag: OPS_LOG_COUNTS_TAG },
    { tag: OPS_LOG_COUNTS_TAG },
    { tag: OPS_LOG_COUNTS_TAG },
  ])
  expect(db.manyOrNone.mock.calls[0][0]).toContain('service <> $3')
  expect(db.manyOrNone.mock.calls[0][1]).toEqual([
    '2026-12-05T20:00:00.000Z',
    '2026-12-06T20:00:00.000Z',
    'ops-digest',
  ])
  expect(sendTextEmail).toHaveBeenCalledTimes(1)
  const [to, subject, text] = jest.mocked(sendTextEmail).mock.calls[0]
  expect(to).toBe('tod@manifold.markets')
  expect(subject).toBe(
    'Ops digest 6 Dec: 1 emailed group, 2 errors, 0 warnings'
  )
  expect(text).toContain('[clean-old-notifications] · scheduler-main')
  expect(text).toContain(
    '  2 errors (1 emailed), 6 Dec 10:00 to 6 Dec 10:30 UTC'
  )
  expect(text).not.toContain('No digest went out')
  // This digest is recorded as sent through 20:00, then the old rows go.
  expect(inserts(db.none).map((c) => c[1])).toEqual([
    [
      '2026-12-06T20:00:00.000Z',
      'ops-digest',
      new Date(NOW).toISOString(),
      subject,
    ],
  ])
  expect(db.none.mock.calls[1][0]).toContain('delete from ops_log_counts')
})

it('fails the run, keeps the rows and records nothing when the email is refused', async () => {
  prod = true
  jest.mocked(sendTextEmail).mockResolvedValue(null)
  const db = database(async () => [row], '2026-12-05T20:00:00.000Z')
  await expect(sendOpsDigest()).rejects.toThrow('[ops-digest] not sent')
  expect(db.none).not.toHaveBeenCalled()
})

it('covers every hour since the last digest that went out, after a failed day (round 3)', async () => {
  prod = true
  jest
    .mocked(sendTextEmail)
    .mockResolvedValue({} as Awaited<ReturnType<typeof sendTextEmail>>)
  // 5 Dec's send failed, so the last one recorded is 4 Dec's.
  const db = database(async () => [row], '2026-12-04T20:00:00.000Z')
  await sendOpsDigest()
  expect(db.manyOrNone.mock.calls[0][1]).toEqual([
    '2026-12-04T20:00:00.000Z',
    '2026-12-06T20:00:00.000Z',
    'ops-digest',
  ])
  const [, , text] = jest.mocked(sendTextEmail).mock.calls[0]
  expect(text).toContain('from 4 Dec 20:00 to 6 Dec 20:00 UTC')
  expect(text).not.toContain('No digest went out')
  expect(inserts(db.none)).toHaveLength(1)
})

it('covers at most 7 days, and says which hours no digest covers (round 3)', async () => {
  prod = true
  jest
    .mocked(sendTextEmail)
    .mockResolvedValue({} as Awaited<ReturnType<typeof sendTextEmail>>)
  const db = database(async () => [row], '2026-11-20T20:00:00.000Z')
  await sendOpsDigest()
  expect(db.manyOrNone.mock.calls[0][1]).toEqual([
    '2026-11-29T20:00:00.000Z',
    '2026-12-06T20:00:00.000Z',
    'ops-digest',
  ])
  const [, , text] = jest.mocked(sendTextEmail).mock.calls[0]
  expect(text.split('\n')[0]).toBe(
    'No digest went out for 20 Nov 20:00 to 29 Nov 20:00 UTC, and one covers at most 7 days: those hours are in no digest.'
  )
})

it('warns into the digest and prunes nothing when a sent digest can’t be recorded (round 4)', async () => {
  prod = true
  jest
    .mocked(sendTextEmail)
    .mockResolvedValue({} as Awaited<ReturnType<typeof sendTextEmail>>)
  const db = database(async () => [row], '2026-12-05T20:00:00.000Z')
  db.none.mockRejectedValueOnce(new Error('lock timeout'))
  await sendOpsDigest()
  expect(sendTextEmail).toHaveBeenCalledTimes(1)
  expect(log.warn).toHaveBeenCalledWith(
    '[ops-digest] sent, but not recorded, so the next digest repeats these hours: lock timeout',
    DIGEST_TAG
  )
  expect(db.none).toHaveBeenCalledTimes(1)
  expect(
    db.none.mock.calls.some((c) =>
      String(c[0]).includes('delete from ops_log_counts')
    )
  ).toBe(false)
})

it('covers every count stored, up to 7 days, before any digest is on record (round 4)', async () => {
  prod = true
  jest
    .mocked(sendTextEmail)
    .mockResolvedValue({} as Awaited<ReturnType<typeof sendTextEmail>>)
  const db = database(async () => [row], null, '2026-12-03T07:00:00.000Z')
  await sendOpsDigest()
  expect(db.manyOrNone.mock.calls[0][1]).toEqual([
    '2026-12-03T07:00:00.000Z',
    '2026-12-06T20:00:00.000Z',
    'ops-digest',
  ])
})

describe('opsDigestWindow', () => {
  const end = Date.parse('2026-12-06T20:00:00Z')
  const H = 3_600_000
  it('starts where the last digest that went out stopped', () => {
    expect(opsDigestWindow({ sentThrough: end - 24 * H }, end)).toEqual({
      start: end - 24 * H,
    })
    expect(
      opsDigestWindow({ sentThrough: end - 6 * H, oldest: end - 99 * H }, end)
    ).toEqual({ start: end - 6 * H })
    expect(opsDigestWindow({ sentThrough: end - 7 * 24 * H }, end)).toEqual({
      start: end - 7 * 24 * H,
    })
  })
  it('caps at 7 days and marks the hours no digest covers', () => {
    expect(opsDigestWindow({ sentThrough: end - 9 * 24 * H }, end)).toEqual({
      start: end - 7 * 24 * H,
      unsentFrom: end - 9 * 24 * H,
    })
  })
  it('starts at the oldest count with none on record (round 4)', () => {
    expect(opsDigestWindow({ oldest: end - 50 * H }, end)).toEqual({
      start: end - 50 * H,
    })
    expect(opsDigestWindow({ oldest: end - 20 * 24 * H }, end)).toEqual({
      start: end - 7 * 24 * H,
      unsentFrom: end - 20 * 24 * H,
    })
  })
  it('falls back to the last day with nothing stored, or for a rerun', () => {
    expect(opsDigestWindow({}, end)).toEqual({ start: end - 24 * H })
    expect(opsDigestWindow({ oldest: end }, end)).toEqual({
      start: end - 24 * H,
    })
    expect(opsDigestWindow({ sentThrough: end }, end)).toEqual({
      start: end - 24 * H,
    })
    expect(opsDigestWindow({ sentThrough: Number.NaN }, end)).toEqual({
      start: end - 24 * H,
    })
  })
})

it('only logs the digest on dev, and records it, with none on record covering a day', async () => {
  const db = database(async () => [row])
  await sendOpsDigest()
  expect(db.manyOrNone.mock.calls[0][1]).toEqual([
    '2026-12-05T20:00:00.000Z',
    '2026-12-06T20:00:00.000Z',
    'ops-digest',
  ])
  expect(inserts(db.none)).toHaveLength(1)
  expect(sendTextEmail).not.toHaveBeenCalled()
  expect(log.info).toHaveBeenCalledWith(
    expect.stringContaining('[ops-digest] not emailed on dev: Ops digest 6 Dec')
  )
})

it('sends nothing and does not throw while the table is missing', async () => {
  prod = true
  const db = database(async () => {
    throw Object.assign(new Error('relation does not exist'), {
      code: '42P01',
    })
  })
  await sendOpsDigest()
  expect(sendTextEmail).not.toHaveBeenCalled()
  expect(log.warn).toHaveBeenCalledWith(
    expect.stringContaining('ops_log_counts is missing')
  )
  expect(db.none).not.toHaveBeenCalled()
})

it('throws any other read failure, so the job-crash alert sees it', async () => {
  database(async () => {
    throw new Error('connection terminated')
  })
  await expect(sendOpsDigest()).rejects.toThrow('connection terminated')
})
