// The scheduler's job-crash alert (backend/scheduler/src/jobs/helpers.ts),
// with croner and scheduler_info stubbed: a job's first crash is a digest
// WARNING, the next one in a row an ERROR (which emails); jobs created with
// alertOnFirstCrash (the perp jobs) ERROR on the first crash.
jest.mock('croner', () => ({
  Cron: jest
    .fn()
    .mockImplementation((_schedule: unknown, options: { name: string }) => ({
      name: options.name,
    })),
}))
jest.mock('shared/supabase/init', () => ({ createSupabaseClient: jest.fn() }))

import { Cron, CronOptions } from 'croner'
import {
  createJob,
  JobOptions,
  resetJobCrashStreaks,
} from 'scheduler/jobs/helpers'
import { log } from 'shared/monitoring/log'
import { createSupabaseClient } from 'shared/supabase/init'

let warn: jest.SpyInstance
let error: jest.SpyInstance
beforeEach(() => {
  resetJobCrashStreaks()
  jest.spyOn(log, 'info').mockImplementation(() => undefined)
  warn = jest.spyOn(log, 'warn').mockImplementation(() => undefined)
  error = jest.spyOn(log, 'error').mockImplementation(() => undefined)
  // log() itself, for the run's 'Starting up.' lines.
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  jest.spyOn(console, 'debug').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

// The job, its croner error handler, and a successful run.
function job(name: string, opts: JobOptions = {}) {
  const cron = createJob(name, null, async () => undefined, opts)
  const calls = jest.mocked(Cron).mock.calls
  const [, options, run] = calls[calls.length - 1] as unknown as [
    unknown,
    CronOptions,
    () => Promise<void>
  ]
  const onCrash = options.catch
  if (typeof onCrash !== 'function') throw new Error('No cron error handler')
  return {
    crash: (err: unknown) => onCrash(err, cron),
    succeed: async () => {
      // scheduler_info: the previous run finished.
      const chain = {
        select: () => chain,
        eq: async () => ({
          data: [{ last_start_time: 1, last_end_time: 2 }],
        }),
        upsert: async () => ({}),
      }
      jest
        .mocked(createSupabaseClient)
        .mockReturnValue({ from: () => chain } as unknown as ReturnType<
          typeof createSupabaseClient
        >)
      await run()
    },
  }
}

it('WARNs for the digest on a first crash and ERRORs on the second in a row', () => {
  const j = job('crash-test')
  j.crash(new Error('boom'))
  expect(warn).toHaveBeenCalledWith(
    '[crash-test] Run failed; ERROR if the next run fails too.',
    expect.objectContaining({ digest: true })
  )
  expect(error).not.toHaveBeenCalled()
  j.crash(new Error('boom'))
  expect(error).toHaveBeenCalledWith(
    '[crash-test] Error during job execution.',
    expect.objectContaining({ err: expect.any(Error) })
  )
})

it('starts again after a run that succeeds', async () => {
  const j = job('recovers-test')
  j.crash(new Error('boom'))
  await j.succeed()
  j.crash(new Error('boom'))
  expect(warn).toHaveBeenCalledTimes(2)
  expect(error).not.toHaveBeenCalled()
})

it('ERRORs on the first crash of a job that alerts on its first crash, unless the error is a transient infra blip', () => {
  const j = job('perp-test', { alertOnFirstCrash: true })
  j.crash(new Error('Query read timeout'))
  expect(warn).toHaveBeenCalledTimes(1)
  expect(error).not.toHaveBeenCalled()
  resetJobCrashStreaks()
  j.crash(new Error('engine invariant broken'))
  expect(error).toHaveBeenCalledWith(
    '[perp-test] Error during job execution.',
    expect.anything()
  )
})

it('runs a job on its own time zone when it names one', () => {
  job('utc-test', { timezone: 'Etc/UTC' })
  const calls = jest.mocked(Cron).mock.calls
  expect((calls[calls.length - 1][1] as CronOptions).timezone).toBe('Etc/UTC')
  job('la-test')
  expect((calls[calls.length - 1][1] as CronOptions).timezone).toBe(
    'America/Los_Angeles'
  )
})
