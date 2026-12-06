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
import { OPS_LOG_COUNTS_TAG } from './monitoring/log-counts'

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

function database(read: () => Promise<unknown[]>) {
  const manyOrNone = jest.fn((_sql: string, _params: unknown[]) => read())
  const none = jest.fn().mockResolvedValue(undefined)
  const task = jest.fn(
    async (_opts: { tag: string }, work: (t: unknown) => unknown) =>
      work({ manyOrNone, none })
  )
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue({ task } as unknown as ReturnType<
      typeof createSupabaseDirectClient
    >)
  return { manyOrNone, none, task }
}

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
  const db = database(async () => [row])
  await sendOpsDigest()
  expect(db.task.mock.calls.map((c) => c[0])).toEqual([
    { tag: OPS_LOG_COUNTS_TAG },
    { tag: OPS_LOG_COUNTS_TAG },
  ])
  expect(db.manyOrNone.mock.calls[0][1]).toEqual([
    '2026-12-05T20:00:00.000Z',
    '2026-12-06T20:00:00.000Z',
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
  expect(db.none.mock.calls[0][0]).toContain('delete from ops_log_counts')
})

it('fails the run, and keeps the rows, when the email is refused', async () => {
  prod = true
  jest.mocked(sendTextEmail).mockResolvedValue(null)
  const db = database(async () => [row])
  await expect(sendOpsDigest()).rejects.toThrow('[ops-digest] not sent')
  expect(db.none).not.toHaveBeenCalled()
})

it('only logs the digest on dev', async () => {
  database(async () => [row])
  await sendOpsDigest()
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
