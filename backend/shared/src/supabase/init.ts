import { DEV_CONFIG } from 'common/envs/dev'
import { PROD_CONFIG } from 'common/envs/prod'
import { createClient } from 'common/supabase/utils'
import { HOUR_MS, MINUTE_MS } from 'common/util/time'
import * as pgPromise from 'pg-promise'
import { IDatabase, ITask } from 'pg-promise'
import { IClient } from 'pg-promise/typescript/pg-subset'
import { getMonitoringContext } from 'shared/monitoring/context'
import {
  isLogCountFlush,
  OPS_LOG_COUNTS_TAG,
} from 'shared/monitoring/log-counts'
import { FAST_TICK_TX_TAG } from 'shared/perps/oracle-tick-bounds'
import { DIGEST_TAG } from 'shared/monitoring/log-counts'
import { METRICS_INTERVAL_MS } from 'shared/monitoring/metric-writer'
import { LOCAL_ONLY, isProd, log, metrics } from '../utils'
import { hideQueryValues } from './query-errors'
export { type SupabaseClient } from 'common/supabase/utils'

export const pgp = pgPromise({
  error(err: any, e: pgPromise.IEventContext) {
    // First, whatever the error: its caller may log it too.
    const failed = hideQueryValues(err, e?.query)
    // Read more: https://node-postgres.com/apis/pool#error
    // Serialization failures (40001) are expected contention under the perp
    // engine's advisory-lock + SERIALIZABLE pattern and are retried by
    // transactWithRetries. Log one line instead of the full client/event
    // dump (the entire pg client state), and keep them below the ERROR
    // severity that GCP log-based alerts page on.
    //
    // Deadlocks (40P01) likewise: every retry helper (transactWithRetries,
    // retrySerializationFailures, the importance score's) runs them again,
    // and reports the last failure itself, so an ERROR here would email for
    // a deadlock its retry already recovered. Not scoped to those helpers'
    // work: this handler runs on pg's socket callbacks, where the caller's
    // async context isn't reliably there to ask, and a deadlock nobody
    // retries still reaches its caller as a thrown error (an API 500, a job
    // crash), which reports it, as a 40001 does. Unlike the perp engine's
    // routine serialization failures, deadlocks are counted in the digest.
    if (err?.code === '40001') {
      log.warn(
        `pg serialization failure (retried or reported by its caller): ${err.message}`
      )
      return
    }
    if (err?.code === '40P01') {
      log.warn(
        `pg deadlock (retried or reported by its caller): ${err.message}`,
        DIGEST_TAG
      )
      return
    }
    // The fast oracle tick sets its own lock/statement timeouts and treats
    // hitting them as a skipped slot, not a fault. This handler runs before
    // any caller-level downgrade, so without scoping it here that deliberate
    // behaviour still lands in ERROR telemetry on every contended tick.
    // Narrow on the tag: the same codes from any other caller stay ERROR,
    // because nobody else asked for them.
    if (
      e?.ctx?.tag === FAST_TICK_TX_TAG &&
      (err?.code === '55P03' || err?.code === '57014')
    ) {
      log.warn(
        `perp oracle tick gave up its slot (${err.code}): ${err.message}`
      )
      return
    }
    // The ops digest's own reads and writes report their failures quietly
    // themselves (a missing ops_log_counts table before its migration runs).
    // A flush's failed pool checkout has no ctx, hence isLogCountFlush.
    if (e?.ctx?.tag === OPS_LOG_COUNTS_TAG || isLogCountFlush()) return
    // Not the event: it holds the values, and the client's whole state.
    log.error('pgPromise background error', {
      error: err,
      ...failed,
      tag: e?.ctx?.tag,
    })
  },
  disconnect() {
    metrics.inc('pg/connections_disconnected')
  },
  transact(e) {
    if (e.ctx.finish) {
      const { ctx } = e
      const { duration, success } = ctx
      if (!duration) return
      const successStr = success ? 'true' : 'false'

      const mctx = getMonitoringContext()
      if (mctx?.baseEndpoint) {
        metrics.push('pg/transaction_duration', duration, {
          baseEndpoint: mctx.baseEndpoint,
          successStr,
        })
      } else if (mctx?.job) {
        metrics.push('pg/transaction_duration', duration, {
          job: mctx.job,
          successStr,
        })
      } else {
        metrics.push('pg/transaction_duration', duration, { successStr })
      }
    }
  },
  query() {
    const ctx = getMonitoringContext()
    if (ctx?.baseEndpoint) {
      metrics.inc('pg/query_count', { baseEndpoint: ctx.baseEndpoint })
    } else if (ctx?.job) {
      metrics.inc('pg/query_count', { job: ctx.job })
    } else {
      metrics.inc('pg/query_count')
    }
  },
})

// get type id via SELECT oid, typname FROM pg_type where typename = '...'

// This loses precision for large numbers (> 2^53). Beware fetching int8 columns with large values.
pgp.pg.types.setTypeParser(20, (value) => parseInt(value, 10)) // int8.
pgp.pg.types.setTypeParser(1700, parseFloat) // numeric

pgp.pg.types.setTypeParser(1082, (value) => value) // date (not timestamp! has no time info so we just parse as string)
pgp.pg.types.setTypeParser(1114, (value) => value) // timestamp
pgp.pg.types.setTypeParser(1184, (value) => value) // timestamptz
export type SupabaseDirectClientTimeout = IDatabase<{}, IClient>
export type SupabaseTransaction = ITask<{}>
export type SupabaseDirectClient =
  | SupabaseDirectClientTimeout
  | SupabaseTransaction

export function getInstanceId() {
  return (
    process.env.SUPABASE_INSTANCE_ID ??
    (isProd() ? PROD_CONFIG.supabaseInstanceId : DEV_CONFIG.supabaseInstanceId)
  )
}
export function getRestInstanceId() {
  return process.env.SUPABASE_REST_INSTANCE_ID ?? getInstanceId()
}

export function getInstanceHostname(instanceId: string) {
  return `${instanceId}.supabase.co`
}
/**@deprecated: Use createSupabaseDirectClient instead. */
export function createSupabaseClient() {
  const instanceId = getRestInstanceId()
  console.log('INSTANCE ID', instanceId)
  if (!instanceId) {
    throw new Error(
      "Can't connect to Supabase; no process.env.SUPABASE_INSTANCE_ID and no instance ID in config."
    )
  }
  const key = process.env.SUPABASE_KEY
  if (!key) {
    throw new Error("Can't connect to Supabase; no process.env.SUPABASE_KEY.")
  }

  // mqp - note that if you want to pass autoRefreshToken: true, you MUST call
  // `client.auth.stopAutoRefresh` on the client when you are done or it will
  // leak the refresh interval!
  log('Creating supabase client connection')

  return createClient(instanceId, key, { auth: { autoRefreshToken: false } })
}

// Use one connection to avoid WARNING: Creating a duplicate database object for the same connection.
let pgpDirect: SupabaseDirectClientTimeout | null = null
export function createSupabaseDirectClient(opts?: {
  instanceId?: string
  password?: string
  idleInTxnTimeout?: number
}): SupabaseDirectClientTimeout {
  if (pgpDirect) return pgpDirect

  const host = process.env.SUPABASE_HOST
  const port = process.env.SUPABASE_PORT
    ? parseInt(process.env.SUPABASE_PORT)
    : 5432

  let dbHost: string
  if (LOCAL_ONLY) {
    if (!host) {
      throw new Error(
        'LOCAL_ONLY mode requires process.env.SUPABASE_HOST to be set.'
      )
    }
    // LOCAL_ONLY mode: connect directly to local Supabase postgres
    dbHost = host
  } else {
    const instanceId = opts?.instanceId ?? getInstanceId()
    if (!instanceId) {
      throw new Error(
        "Can't connect to Supabase; no process.env.SUPABASE_INSTANCE_ID and no instance ID in config."
      )
    }
    dbHost = `db.${getInstanceHostname(instanceId)}`
  }

  const password = opts?.password ?? process.env.SUPABASE_PASSWORD
  if (!password) {
    throw new Error(
      "Can't connect to Supabase; no process.env.SUPABASE_PASSWORD."
    )
  }

  // How long the client waits for any one query before giving up with
  // 'Query read timeout'.
  const queryTimeout = HOUR_MS

  // Server-side cap on total statement runtime, including lock waits.
  // Request-serving processes set a tight one via env (in
  // backend/api/ecosystem.config.js): without it, queries that are slow only
  // because the db's disk throughput is saturated pile up for hundreds of
  // seconds and amplify the saturation.
  //
  // Everything else — the scheduler, ad-hoc scripts — legitimately runs long
  // statements, so it gets a cap just under queryTimeout rather than none.
  // query_timeout only stops the client WAITING: the statement it gave up on
  // keeps running on the server, holding I/O and its connection, long after
  // anything can use the result — the path update-stats' 68-day scan took
  // every night from 2026-09-20. A minute's margin makes the server cancel
  // first, so the caller gets a clean 'canceling statement due to statement
  // timeout' and the connection stays usable. `set local statement_timeout`
  // inside a transaction still overrides this, in either direction.
  const statementTimeout = process.env.PG_STATEMENT_TIMEOUT_MS
    ? parseInt(process.env.PG_STATEMENT_TIMEOUT_MS)
    : queryTimeout - MINUTE_MS

  log('Connecting to postgres at ' + dbHost + ':' + port)
  const client = pgp({
    host: dbHost,
    port: port,
    user: `postgres`,
    password: password,

    // ian: query_timeout doesn't cancel long-running queries, it just stops waiting for them
    // (statement_timeout below is what cancels them)
    query_timeout: queryTimeout, // mqp: debugging scheduled job behavior

    // ian: during a pool-depletion-related outage, we can cancel any stuck queries
    // without a huge backlog of waiting connections instead of redeploying the api.
    // See queries to run during outage here: https://www.notion.so/manifoldmarkets/Backend-resources-8fba2b67cad04dd188564442c5876bfa?pvs=4#a8629a618e9e44ee9b6bbe408b10f9ff
    connectionTimeoutMillis: 10_000,

    // TCP keepalive, so a connection whose peer has silently gone away is torn
    // down by the kernel instead of sitting there until query_timeout. On
    // 2026-10-17 from ~09:25 UTC three statements on the main scheduler (a
    // clean-old-notifications delete chunk, the mv_ach_volume refresh and the
    // sports-odds-resolve poll) each hung for exactly the 60-minute client
    // timeout and failed with 'Query read timeout'. The 59-minute server-side
    // statement_timeout never fired, so nothing was running on the server: the
    // sockets were dead. With keepalive the kernel starts probing after
    // keepAliveInitialDelayMillis of silence and gives up after the OS probe
    // schedule (Linux default: 9 probes, 75 s apart), so a dead peer surfaces
    // in about 12 minutes as a connection error the pool discards, rather
    // than an hour-long hang that croner's `protect` turns into an hour of
    // skipped runs.
    keepAlive: true,
    keepAliveInitialDelayMillis: 30_000,

    // ian: during the past few outages we've seen a lot of "idle in transaction" connections
    // that last for approx. an hour. See: https://docs.google.com/spreadsheets/d/1GrXMQtPXRL3j3dSza7rwI4fRmFjabk0x1sJYoTRKpoE/edit?gid=801504140#gid=801504140
    // Although we don't yet know the cause, setting this timeout will limit the damage
    // from these connections. We should figure out the cause ASAP.
    idle_in_transaction_session_timeout: opts?.idleInTxnTimeout ?? 60_000, // 1 minute
    statement_timeout: statementTimeout,
    max: 40,
  })
  const pool = client.$pool
  pool.on('connect', () => metrics.inc('pg/connections_established'))
  pool.on('remove', () => metrics.inc('pg/connections_terminated'))
  pool.on('acquire', () => metrics.inc('pg/connections_acquired'))
  pool.on('release', () => metrics.inc('pg/connections_released'))
  setInterval(() => {
    metrics.set('pg/pool_connections', pool.waitingCount, { state: 'waiting' })
    metrics.set('pg/pool_connections', pool.idleCount, { state: 'idle' })
    metrics.set('pg/pool_connections', pool.expiredCount, { state: 'expired' })
    metrics.set('pg/pool_connections', pool.totalCount, { state: 'total' })
  }, METRICS_INTERVAL_MS)

  pgpDirect = client
  return pgpDirect
}

export const SERIAL_MODE = new pgp.txMode.TransactionMode({
  tiLevel: pgp.txMode.isolationLevel.serializable,
  readOnly: false,
  deferrable: false,
})

export const READ_ONLY_REPEATABLE_MODE = new pgp.txMode.TransactionMode({
  tiLevel: pgp.txMode.isolationLevel.repeatableRead,
  readOnly: true,
  deferrable: false,
})
