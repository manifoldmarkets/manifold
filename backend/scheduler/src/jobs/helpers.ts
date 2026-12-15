import { Cron, CronOptions } from 'croner'
import { log } from 'shared/monitoring/log'
import { withMonitoringContext } from 'shared/monitoring/context'
import { DIGEST_TAG } from 'shared/monitoring/log-counts'
import * as crypto from 'crypto'
import { createSupabaseClient } from 'shared/supabase/init'

// type for scheduled job functions
export type JobContext = {
  lastEndTime?: number
  lastStartTime?: number
}

// A run that throws logs a WARNING, tagged for the daily ops digest, and the
// job-crash alert policy (severity>=ERROR) stays quiet: most crashes are
// isolated (DB pool churn, a brief network loss, one slow provider) and the
// next scheduled run recovers. It logs ERROR, and emails, when the same job
// fails twice in a row. Jobs created with alertOnFirstCrash (the perp jobs)
// log ERROR on their first crash too, unless the error is a known-transient
// infra class; jobs created with alertOnAnyFirstCrash (the main jobs that
// move mana, ./mana-jobs.ts) log ERROR on their first crash whatever it is:
// a query timeout after paying one recipient still leaves the rest unpaid.
//
// "Twice in a row" has to survive a process restart. Counted only in memory,
// it reset whenever the container restarted, which for a once-a-day job is
// most days: update-stats failed on 'Query read timeout' every night from
// 2026-09-20 and logged ten of those failures as first-time WARNINGs, so the
// alert never fired. scheduler_info already records it durably — a run
// writes last_start_time when it starts and last_end_time only when it
// succeeds — so a previous run that started and never ended counts as the
// first failure of a streak.
const TRANSIENT_ERROR_SNIPPETS = [
  'Connection terminated due to connection timeout',
  'timeout exceeded when trying to connect',
  'Query read timeout',
  'Client has encountered a connection error and is not queryable',
]

const isTransientInfraError = (err: unknown) => {
  const message = err instanceof Error ? err.message : String(err)
  return TRANSIENT_ERROR_SNIPPETS.some((s) => message.includes(s))
}

const consecutiveFailures = new Map<string, number>()
// Per job: did the previous run start and never finish (threw, or the process
// died mid-run)? Re-read from scheduler_info at the start of every run.
const previousRunUnfinished = new Map<string, boolean>()
const alertsOnFirstCrash = new Map<string, 'unless-transient' | 'always'>()

/** For tests: forget every job's crash streak. */
export const resetJobCrashStreaks = () => {
  consecutiveFailures.clear()
  previousRunUnfinished.clear()
}

// todo: would be nice if somehow we got these hooked up to the job logging context
const DEFAULT_OPTS: CronOptions = {
  timezone: 'America/Los_Angeles',
  protect: (job) => {
    log.warn(
      `[${job.name}] Still alive (since ${job.currentRun()?.toISOString()}).`
    )
  },
  catch: (err, job) => {
    const details: Record<string, any> = { err }
    if (err instanceof Error) {
      details.stack = err.stack
    }
    const name = job.name ?? 'unnamed'
    const failures = (consecutiveFailures.get(name) ?? 0) + 1
    consecutiveFailures.set(name, failures)
    const repeated = failures > 1 || previousRunUnfinished.get(name) === true
    const firstCrash = alertsOnFirstCrash.get(name)
    if (
      !repeated &&
      (firstCrash === undefined ||
        (firstCrash === 'unless-transient' && isTransientInfraError(err)))
    ) {
      log.warn(`[${name}] Run failed; ERROR if the next run fails too.`, {
        ...details,
        ...DIGEST_TAG,
      })
      return
    }
    log.error(`[${name}] Error during job execution.`, details)
  },
}

export type JobOptions = {
  /** The schedule's time zone, if not America/Los_Angeles. */
  timezone?: string
  /** Log ERROR on the first crash, not only on two in a row, unless the
   * error is a known-transient infra blip. */
  alertOnFirstCrash?: boolean
  /** Log ERROR on the first crash, whatever the error: for jobs that move
   * mana, which a crash can leave part-way. */
  alertOnAnyFirstCrash?: boolean
}

export function createJob(
  name: string,
  schedule: string | null,
  fn: (ctx: JobContext) => Promise<void>,
  jobOpts: JobOptions = {}
) {
  if (jobOpts.alertOnAnyFirstCrash) alertsOnFirstCrash.set(name, 'always')
  else if (jobOpts.alertOnFirstCrash)
    alertsOnFirstCrash.set(name, 'unless-transient')
  else alertsOnFirstCrash.delete(name)
  const opts = {
    name,
    ...DEFAULT_OPTS,
    ...(jobOpts.timezone ? { timezone: jobOpts.timezone } : {}),
  }
  return new Cron(schedule ?? new Date(0), opts, async () => {
    const traceId = crypto.randomUUID()
    const context = { job: name, traceId }
    return await withMonitoringContext(context, async () => {
      log('Starting up.')
      const db = createSupabaseClient()

      // Get last end/start time in case the function wants to use them.
      // Read before overwriting last_start_time below so the value reflects
      // the PREVIOUS run's start, not the current one.
      const priorInfo = (
        await db
          .from('scheduler_info')
          .select('last_end_time, last_start_time')
          .eq('job_name', name)
      ).data?.[0]
      const lastEndTimeStamp = priorInfo?.last_end_time
      const lastStartTimeStamp = priorInfo?.last_start_time
      previousRunUnfinished.set(
        name,
        !!lastStartTimeStamp &&
          (!lastEndTimeStamp ||
            new Date(lastEndTimeStamp) < new Date(lastStartTimeStamp))
      )

      // Update last start time
      await db
        .from('scheduler_info')
        .upsert(
          { job_name: name, last_start_time: new Date().toISOString() },
          { onConflict: 'job_name' }
        )
      log(`Last end time: ${lastEndTimeStamp ?? 'never'}`)

      const jobPromise = fn({
        lastEndTime: lastEndTimeStamp
          ? new Date(lastEndTimeStamp).valueOf()
          : undefined,
        lastStartTime: lastStartTimeStamp
          ? new Date(lastStartTimeStamp).valueOf()
          : undefined,
      })

      await jobPromise
      consecutiveFailures.delete(name)
      // Update last end time
      await db
        .from('scheduler_info')
        .upsert(
          { job_name: name, last_end_time: new Date().toISOString() },
          { onConflict: 'job_name' }
        )
      log('Shutting down.')
    })
  })
}
