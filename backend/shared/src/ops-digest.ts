// The daily ops digest: one email listing every ERROR line, and every WARNING
// tagged for the digest, from the API and both schedulers over the last day,
// grouped by job and [prefix]. Each process counts its own lines in memory
// (monitoring/log-counts.ts) and flushes them here every five minutes into
// ops_log_counts, one row per hour, service and group. The main scheduler's
// send-ops-digest job reads the rows since the last digest that went out
// (at most 7 days, usually one) and sends the email.
//
// Until migration 2026120601_ops_log_counts.sql has run, the table is
// missing: flushes drop their counts with one INFO line an hour, and logging
// carries on as before.
//
// A digest can be slightly off, and that is accepted (it's a summary; the
// logs themselves are complete):
// - a flush whose write committed but whose reply was lost puts the batch
//   back, and the next flush adds it again: those counts double;
// - a restart (the API's daily one, a deploy, a scheduler SIGTERM) drops
//   what was counted since the last flush, up to five minutes;
// - counts flushed late, after the digest covering their hour was sent (the
//   database down across the send), land in an hour that digest already
//   read, and no digest shows them;
// - past 1,000 groups between flushes new ones fold into '(other)', a
//   database down for long keeps at most 2,000 groups of unsaved counts and
//   drops the rest, and the email lists 40 groups a section, then a count
//   of the rest.

import { DAY_MS, MINUTE_MS, HOUR_MS } from 'common/util/time'
import { groupBy, sortBy, sumBy, uniq } from 'lodash'
import { log } from './monitoring/log'
import {
  drainLogCounts,
  enableLogCounting,
  OPS_LOG_COUNTS_TAG,
  restoreLogCounts,
  runAsLogCountFlush,
} from './monitoring/log-counts'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from './supabase/init'

export const OPS_DIGEST_EMAIL = 'tod@manifold.markets'
export const OPS_LOG_FLUSH_MS = 5 * MINUTE_MS
const RETENTION_DAYS = 30

export const isMissingTable = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === '42P01'

// One quiet line an hour about a flush that didn't land, per process.
let lastFlushNotice = -Infinity
const noticeHourly = (line: string, warn: boolean, now: number) => {
  if (now - lastFlushNotice < HOUR_MS) return
  lastFlushNotice = now
  if (warn) log.warn(line)
  else log.info(line)
}

/**
 * Write what this process counted since the last flush. Never throws and
 * never logs above WARN: it runs on a timer, beside everything else.
 */
export async function flushLogCounts(
  pg: SupabaseDirectClient,
  service: string,
  now = Date.now()
): Promise<'empty' | 'saved' | 'missing' | 'failed'> {
  const entries = drainLogCounts()
  if (entries.length === 0) return 'empty'
  const iso = (ms: number) => new Date(ms).toISOString()
  try {
    // As the flush: the pg error handler stays quiet for it, a failed pool
    // checkout included, and this reports it below.
    await runAsLogCountFlush(() =>
      pg.task({ tag: OPS_LOG_COUNTS_TAG }, (t) =>
        t.none(
          `insert into ops_log_counts
           (hour, service, key, level, job, label, count, alerted_count,
            first_at, last_at, sample)
         select u.hour, $1, u.key, u.level, u.job, u.label, u.count,
                u.alerted_count, u.first_at, u.last_at, u.sample
         from unnest($2::timestamptz[], $3::text[], $4::text[], $5::text[],
                     $6::text[], $7::int[], $8::int[], $9::timestamptz[],
                     $10::timestamptz[], $11::text[])
           as u(hour, key, level, job, label, count, alerted_count,
                first_at, last_at, sample)
         on conflict (hour, service, key) do update set
           count = ops_log_counts.count + excluded.count,
           alerted_count = ops_log_counts.alerted_count + excluded.alerted_count,
           first_at = least(ops_log_counts.first_at, excluded.first_at),
           last_at = greatest(ops_log_counts.last_at, excluded.last_at)`,
          [
            service,
            entries.map((e) => iso(e.hour)),
            entries.map((e) => e.key),
            entries.map((e) => e.level),
            entries.map((e) => e.job),
            entries.map((e) => e.label),
            entries.map((e) => e.count),
            entries.map((e) => e.alertedCount),
            entries.map((e) => iso(e.firstAt)),
            entries.map((e) => iso(e.lastAt)),
            entries.map((e) => e.sample),
          ]
        )
      )
    )
    return 'saved'
  } catch (error) {
    if (isMissingTable(error)) {
      noticeHourly(
        `[ops-digest] ops_log_counts doesn't exist yet (migration 2026120601_ops_log_counts.sql), so log counts are dropped`,
        false,
        now
      )
      return 'missing'
    }
    restoreLogCounts(entries)
    noticeHourly(
      `[ops-digest] couldn't save log counts; trying again in ${
        OPS_LOG_FLUSH_MS / MINUTE_MS
      } minutes: ${error instanceof Error ? error.message : String(error)}`,
      true,
      now
    )
    return 'failed'
  }
}

/**
 * Count this process's ERROR and digest WARNING lines, and flush them every
 * five minutes. `service` names the process in the digest.
 */
export function startLogCountFlusher(service: string) {
  enableLogCounting()
  const timer = setInterval(() => {
    // The client is made inside the async function, so that its throwing is
    // a rejection caught here too, not an exception in the timer.
    const flush = async () =>
      flushLogCounts(createSupabaseDirectClient(), service)
    void flush().catch(() => {
      // flushLogCounts doesn't throw; this keeps a future edit from
      // becoming an unhandled rejection.
    })
  }, OPS_LOG_FLUSH_MS)
  timer.unref()
  return timer
}

export type OpsLogCountRow = {
  hour: string
  service: string
  level: 'error' | 'warn'
  job: string
  label: string
  count: number
  alerted_count: number
  first_at: string
  last_at: string
  sample: string
}

// Each digest that goes out records itself as a row of its own in
// ops_log_counts: service 'ops-digest', its hour the end of the hours it
// covered. The next digest starts there, so a day whose send failed is in the
// next one that goes out. No process flushes under that service, the digest's
// read leaves it out, and the prune only runs once a digest that went out has
// written its row, so the latest is always there.
export const OPS_DIGEST_SENT_SERVICE = 'ops-digest'
// A digest covers at most this much: after a week of failed sends, the email
// says which hours no digest covered rather than growing without bound.
export const OPS_DIGEST_MAX_WINDOW_MS = 7 * DAY_MS

/** The rows for the hours in [start, end), without the digest's own rows. */
export const readOpsLogCounts = (
  pg: SupabaseDirectClient,
  start: number,
  end: number
) =>
  pg.task({ tag: OPS_LOG_COUNTS_TAG }, (t) =>
    t.manyOrNone<OpsLogCountRow>(
      `select hour, service, level, job, label, count, alerted_count,
              first_at, last_at, sample
       from ops_log_counts
       where hour >= $1 and hour < $2 and service <> $3`,
      [
        new Date(start).toISOString(),
        new Date(end).toISOString(),
        OPS_DIGEST_SENT_SERVICE,
      ]
    )
  )

export type OpsDigestStored = {
  /** The end of the hours the last digest that went out covered. */
  sentThrough?: number
  /** The hour of the oldest count stored. */
  oldest?: number
}

const finiteOrUndefined = (n: unknown) =>
  typeof n === 'number' && Number.isFinite(n) ? n : undefined

/** Where the last digest that went out stopped, and the oldest count kept. */
export const readOpsDigestStored = (pg: SupabaseDirectClient) =>
  pg.task({ tag: OPS_LOG_COUNTS_TAG }, async (t): Promise<OpsDigestStored> => {
    const found = await t.oneOrNone<{
      sent_through: number | null
      oldest: number | null
    }>(
      `select
           (extract(epoch from max(hour) filter (where service = $1)) * 1000)::bigint
             as sent_through,
           (extract(epoch from min(hour) filter (where service <> $1)) * 1000)::bigint
             as oldest
         from ops_log_counts`,
      [OPS_DIGEST_SENT_SERVICE]
    )
    return {
      sentThrough: finiteOrUndefined(found?.sent_through),
      oldest: finiteOrUndefined(found?.oldest),
    }
  })

/** Record a digest that went out, covering the hours up to `end`. */
export const recordOpsDigestSent = (
  pg: SupabaseDirectClient,
  end: number,
  subject: string,
  now: number
) =>
  pg.task({ tag: OPS_LOG_COUNTS_TAG }, (t) =>
    t.none(
      `insert into ops_log_counts
         (hour, service, key, level, job, label, count, alerted_count,
          first_at, last_at, sample)
       values ($1, $2, 'sent', 'warn', 'send-ops-digest', 'digest sent', 1, 0,
               $3, $3, $4)
       on conflict (hour, service, key) do update
         set count = ops_log_counts.count + 1,
             last_at = excluded.last_at,
             sample = excluded.sample`,
      [
        new Date(end).toISOString(),
        OPS_DIGEST_SENT_SERVICE,
        new Date(now).toISOString(),
        subject,
      ]
    )
  )

/**
 * The hours the digest ending at `end` covers, at most 7 days back
 * (`unsentFrom` then marks where the hours no digest covers begin): from
 * where the last one that went out stopped, or with none on record (the
 * first digest), from the oldest count stored. A rerun after one already sent
 * through this hour sends the last day again.
 */
export function opsDigestWindow(stored: OpsDigestStored, end: number) {
  const { sentThrough, oldest } = stored
  const from =
    sentThrough !== undefined && Number.isFinite(sentThrough)
      ? sentThrough
      : oldest !== undefined && Number.isFinite(oldest)
      ? oldest
      : undefined
  if (from === undefined || from >= end) return { start: end - DAY_MS }
  const earliest = end - OPS_DIGEST_MAX_WINDOW_MS
  return from < earliest
    ? { start: earliest, unsentFrom: from }
    : { start: from }
}

export const pruneOpsLogCounts = (pg: SupabaseDirectClient) =>
  pg.task({ tag: OPS_LOG_COUNTS_TAG }, (t) =>
    t.none(
      `delete from ops_log_counts where hour < now() - $1::int * interval '1 day'`,
      [RETENTION_DAYS]
    )
  )

export type DigestGroup = {
  job: string
  label: string
  services: string[]
  errors: number
  warnings: number
  alerted: number
  firstAt: number
  lastAt: number
  sample: string
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]
const pad = (n: number) => String(n).padStart(2, '0')
const day = (ms: number) => {
  const d = new Date(ms)
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
}
const time = (ms: number) => {
  const d = new Date(ms)
  return `${day(ms)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}
const plural = (n: number, word: string) =>
  `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`

/** The rows grouped by job and label, across services and hours. */
export function groupOpsLogCounts(rows: OpsLogCountRow[]): DigestGroup[] {
  return Object.values(groupBy(rows, (r) => `${r.job}|${r.label}`)).map(
    (group) => {
      // The sample: the earliest error's, or the earliest warning's.
      const sampleRow = sortBy(
        group,
        (r) => (r.level === 'error' ? 0 : 1),
        (r) => Date.parse(r.first_at)
      )[0]
      return {
        job: group[0].job,
        label: group[0].label,
        services: uniq(group.map((r) => r.service)).sort(),
        errors: sumBy(group, (r) => (r.level === 'error' ? r.count : 0)),
        warnings: sumBy(group, (r) => (r.level === 'warn' ? r.count : 0)),
        alerted: sumBy(group, (r) => r.alerted_count),
        firstAt: Math.min(...group.map((r) => Date.parse(r.first_at))),
        lastAt: Math.max(...group.map((r) => Date.parse(r.last_at))),
        sample: sampleRow.sample,
      }
    }
  )
}

const MAX_GROUPS_PER_SECTION = 40
const MAX_SAMPLE_CHARS = 300

const formatGroup = (g: DigestGroup) => {
  const where = [
    g.label,
    ...(g.job && g.label !== `[${g.job}]` ? [g.job] : []),
    g.services.join(', '),
  ].join(' · ')
  const counts = [
    ...(g.errors > 0
      ? [
          `${plural(g.errors, 'error')}${
            g.alerted === 0
              ? ''
              : g.alerted === g.errors
              ? ' (emailed)'
              : ` (${g.alerted} emailed)`
          }`,
        ]
      : []),
    ...(g.warnings > 0 ? [plural(g.warnings, 'warning')] : []),
  ].join(', ')
  const span =
    g.firstAt === g.lastAt
      ? `at ${time(g.firstAt)}`
      : `${time(g.firstAt)} to ${time(g.lastAt)}`
  const sample = g.sample.split('\n', 1)[0].replace(/\s+/g, ' ').trim()
  return [
    where,
    `  ${counts}, ${span} UTC`,
    `  e.g. ${
      sample.length > MAX_SAMPLE_CHARS
        ? sample.slice(0, MAX_SAMPLE_CHARS) + '…'
        : sample
    }`,
  ].join('\n')
}

const formatSection = (title: string, groups: DigestGroup[]) => {
  if (groups.length === 0) return []
  const sorted = sortBy(groups, (g) => -(g.errors + g.warnings), 'label')
  const shown = sorted.slice(0, MAX_GROUPS_PER_SECTION)
  const rest = sorted.slice(MAX_GROUPS_PER_SECTION)
  return [
    `${title} (${groups.length})`,
    '',
    ...shown.map((g) => formatGroup(g) + '\n'),
    ...(rest.length > 0
      ? [
          `…and ${plural(rest.length, 'more group')}, ${plural(
            sumBy(rest, (g) => g.errors + g.warnings),
            'line'
          )}.\n`,
        ]
      : []),
  ]
}

/**
 * The digest email for the hours in [start, end). Three sections: groups
 * with an ERROR that emailed at the time, groups with ERRORs that didn't, and
 * groups with only digest WARNINGs (failures that hadn't lasted long enough
 * to email, and things nobody can act on).
 */
export function buildOpsDigest(
  rows: OpsLogCountRow[],
  opts: { start: number; end: number; unsentFrom?: number }
) {
  const { start, end, unsentFrom } = opts
  const groups = groupOpsLogCounts(rows)
  const emailed = groups.filter((g) => g.alerted > 0)
  const quietErrors = groups.filter((g) => g.errors > 0 && g.alerted === 0)
  const warningsOnly = groups.filter((g) => g.errors === 0)
  const errors = sumBy(groups, (g) => g.errors)
  const warnings = sumBy(groups, (g) => g.warnings)
  const services = uniq(rows.map((r) => r.service)).sort()

  const subject = `Ops digest ${day(end)}: ${plural(
    emailed.length,
    'emailed group'
  )}, ${plural(errors, 'error')}, ${plural(warnings, 'warning')}`
  const window = `${time(start)} to ${time(end)} UTC`
  const unsent =
    unsentFrom === undefined
      ? []
      : [
          `No digest went out for ${time(unsentFrom)} to ${time(
            start
          )} UTC, and one covers at most 7 days: those hours are in no digest.`,
          '',
        ]
  const body =
    groups.length === 0
      ? [
          `No errors or digest warnings were logged from ${window}.`,
          '',
          'If that seems unlikely, check that the API and both schedulers are on a build that counts them, and that migration 2026120601_ops_log_counts.sql has run.',
        ].join('\n')
      : [
          `Errors and digest warnings logged from ${window}, by ${services.join(
            ', '
          )}: ${plural(errors, 'error')} and ${plural(
            warnings,
            'warning'
          )} in ${plural(groups.length, 'group')}.`,
          '',
          ...formatSection('Emailed when it happened', emailed),
          ...formatSection("Errors that didn't email", quietErrors),
          ...formatSection(
            'Warnings only (no email: not failing long enough, or nothing to do)',
            warningsOnly
          ),
        ]
          .join('\n')
          .trimEnd()
  const text = [...unsent, body].join('\n')
  return { subject, text, groups }
}
