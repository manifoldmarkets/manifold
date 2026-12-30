// Run the report CLI against an in-memory Postgres with a fixed clock.
const assert = require('node:assert/strict')
const { test, before, beforeEach, after } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const { txMode } = require('pg-promise')()
const { PGlite } = require('./runtime/node_modules/@electric-sql/pglite')
const { load } = require('./load-ts.cjs')
const home = load('common/src/home/home-rollout.ts', { '../ab-test': {} })
const browse = load('common/src/browse-rollout.ts', { './ab-test': {} })

const launch = '2026-12-01T12:00:00Z'
const start = '2026-12-03'
const end = '2026-12-05'
const asOf = '2026-12-13T12:00:00Z'
const entry = Date.parse('2026-12-03T12:00:00Z')
const hour = 3600000
const day = 24 * hour
const at = (hours) => new Date(entry + hours * hour).toISOString()
const db = new PGlite()

before(async () => {
  await db.exec(`
    create table user_events (id bigint generated always as identity primary key,
      ts timestamptz not null, name text not null, data jsonb not null);
    create index user_events_ts on user_events(ts desc);
    create table users (id text primary key, created_time timestamptz not null);
    create index users_created_time on users(created_time desc);
    create table private_users (id text primary key, data jsonb not null);
    create table contract_bets (user_id text, created_time timestamptz,
      amount numeric default 10, shares numeric default 20, is_api boolean,
      is_redemption boolean, data jsonb);
    create index contract_bets_user_id_created_time on contract_bets(user_id, created_time desc);
    create table contract_perp_events (user_id text, ts timestamptz, event_type text, data jsonb);
    create index contract_perp_events_user_ts on contract_perp_events(user_id, ts desc);
  `)
})
beforeEach(() =>
  db.exec(
    'truncate user_events, users, private_users, contract_bets, contract_perp_events'
  )
)
after(() => db.close())

const event = (browserId, hours, name, fields = {}) =>
  db.query('insert into user_events(ts, name, data) values ($1,$2,$3)', [
    at(hours),
    name,
    { environment: 'production', browserId, deviceId: browserId, ...fields },
  ])
const expose = (id, hours = 0, fields = {}) =>
  event(id, hours, home.HOME_EXPOSURE_EVENT, {
    experiment: home.HOME_EXPERIMENT,
    variant: 'treatment',
    ...fields,
  })
async function signup(id, hours = 1, token = id) {
  await db.query('insert into users values ($1,$2)', [id, at(hours)])
  await db.query('insert into private_users values ($1,$2)', [
    id,
    { initialDeviceToken: token },
  ])
}
const bet = (id, hours, data = {}) =>
  db.query(
    'insert into contract_bets(user_id, created_time, data) values ($1,$2,$3)',
    [id, at(hours), data]
  )

// Capture the two tables and the statements the CLI actually issues.
async function report({
  explain = false,
  until = end,
  now = asOf,
  error,
} = {}) {
  const tables = []
  const reads = []
  const plans = []
  let options
  let begin
  const errors = []
  let finish
  const done = new Promise((resolve) => (finish = resolve))
  async function run({ text, values }) {
    if (error) throw error
    if (explain) {
      const plan = await db.query(
        'explain (analyze, costs off) ' + text,
        values
      )
      plans.push(...plan.rows.map((r) => r['QUERY PLAN']))
    }
    return (await db.query(text, values)).rows
  }
  const pg = {
    none: (sql) => db.exec(sql),
    manyOrNone: async (query) => {
      const rows = await run(query)
      reads.push({ values: query.values, rows })
      return rows
    },
    one: async (query) => (await run(query))[0],
  }
  const pgp = Object.assign(
    (config) => {
      options = config
      return {
        tx: async ({ mode }, run) => {
          begin = mode.begin()
          await db.exec(begin)
          return run(pg)
        },
      }
    },
    {
      txMode,
      end: () => finish(),
    }
  )
  try {
    load(
      'backend/scripts/home-landing-report.ts',
      {
        'common/browse-rollout': browse,
        'common/home/home-rollout': home,
        fs,
        path,
        'pg-promise': () => pgp,
      },
      {
        __dirname: path.join(__dirname, '..'),
        Date: class extends Date {
          constructor(value) {
            super(value ?? now)
          }
        },
        process: {
          argv: [
            'node',
            'home-landing-report.ts',
            start,
            ...(until ? [until] : []),
          ],
          env: {
            HOME_REPORT_DATABASE_URL: 'unused',
            HOME_EXPERIMENT_START: launch,
          },
        },
        console: {
          log() {},
          table: (rows) => tables.push(Array.from(rows)),
          error: (...args) => errors.push(args.join(' ')),
        },
      }
    )
    await done
    if (errors.length) throw new Error(errors.join('\n'))
    const [summary, daily] = tables
    const arm = summary.find(
      (row) => row.variant === 'treatment' && row.browse_params === null
    )
    return { summary, daily, arm, reads, plans, options, begin }
  } finally {
    await db.exec('rollback')
  }
}

test('daily scans use a read-only transaction with a new snapshot per statement', async () => {
  const { begin } = await report()
  assert.equal(begin, 'begin isolation level read committed read only')
})

test('a failed scan reports the code and message without the connection string', async () => {
  const error = Object.assign(new Error('conflict with recovery on unused'), {
    code: '40001',
  })
  await assert.rejects(report({ error }), (failure) => {
    assert.match(
      failure.message,
      /^Home report failed[^\n]+\n40001.*conflict with recovery/
    )
    assert.doesNotMatch(failure.message, /unused/)
    return true
  })
})

test('a funded order needs a positive fill within 24 hours of signup', async () => {
  const fill = (hours, amount = 10) => ({
    timestamp: entry + hours * hour,
    amount,
  })
  const invalid = [{ timestamp: 'bad', amount: 5 }, fill(4, 'bad')]
  for (const [id, data] of [
    ['late', { fills: [fill(4, 0), fill(75)] }],
    ['boundary', { fills: [fill(25)] }],
    ['invalid', { fills: invalid }],
    ['filled', { fills: [...invalid, fill(26), fill(24.5)] }],
    ['empty', { fills: [] }],
    ['market', {}],
  ]) {
    await expose(id)
    await signup(id)
    await bet(id, 3, data)
  }
  const { arm } = await report()
  assert.equal(arm.signups_1d, 6)
  assert.equal(arm.funded, 3)
})

test('both arms count Browse on / and count each Home action once', async () => {
  for (const variant of ['control', 'treatment']) {
    await expose(variant, 0, { variant, browseParams: true })
    for (const location of ['browse card', 'contract table']) {
      await event(variant, 1, 'bet intent', { path: '/', location })
    }
    await event(variant, 2, 'click browse contract', { path: '/' })
    await event(variant, 3, 'click browse contract', { path: '/browse' })
    await event(variant, 4, 'bet intent', {
      path: '/browse',
      location: 'browse card',
    })
    await event(variant, 24, 'bet intent', {
      path: '/',
      location: 'browse card',
    })
  }
  const fields = { experiment: home.HOME_EXPERIMENT }
  await event('treatment', 5, 'home bet press', fields)
  await event('treatment', 5, 'bet intent', {
    path: '/',
    location: 'home card',
  })
  await event('treatment', 6, 'home card click', fields)
  const { summary, arm } = await report()
  assert.equal(arm.bet_presses, 3)
  assert.equal(arm.market_clicks, 2)
  const control = summary.find(
    (row) => row.variant === 'control' && row.browse_params === true
  )
  assert.equal(control.bet_presses, 2)
  assert.equal(control.market_clicks, 1)
  assert.equal(summary.length, 4)
})

test('the second signup can fund the browser while only the first sets the calendar day', async () => {
  await expose('first')
  await signup('first')
  await event('first', 13, browse.BROWSE_EXPOSURE_EVENT, { deviceId: 'next' })
  await signup('second', 14, 'next')
  await bet('second', 37)
  const { arm, daily } = await report()
  assert.equal(arm.funded, 1)
  assert.equal(arm.entrants, 1)
  assert.equal(arm.signups_1d, 1)
  assert.equal(arm.signups_in_mature_2d, 1)
  assert.deepEqual(daily, [
    { day: start, variant: 'treatment', entrants: 1, signups: 1 },
  ])
})

test('only user opens and adds within the signup window fund perp traders', async () => {
  for (const [id, type, hours, data] of [
    ['open', 'open', 1, {}],
    ['add', 'add', 24, { isApi: false }],
    ['api', 'open', 2, { isApi: true }],
    ['flip', 'open', 2, { reason: 'flip' }],
    ['resolve', 'add', 2, { reason: 'resolve-market' }],
    ['closed', 'close', 2, {}],
    ['late', 'open', 25, {}],
    ['early', 'open', 0, {}],
  ]) {
    await expose(id)
    await signup(id)
    await db.query('insert into contract_perp_events values ($1,$2,$3,$4)', [
      id,
      at(hours),
      type,
      data,
    ])
  }
  const { arm } = await report()
  assert.equal(arm.funded, 2)
})

test('reads one UTC day at a time and combines first exposures across days', async () => {
  await expose('old', -48)
  await expose('old')
  await expose('one', -49)
  await expose('one')
  await expose('one', 24, { variant: 'control' })
  await expose('two', 24)
  await signup('one', 13)
  await signup('two', 25)
  await event('two', 24 + 7 * 24, browse.BROWSE_EXPOSURE_EVENT)
  await event('before', -24, browse.BROWSE_EXPOSURE_EVENT)
  await event('before', -24, 'bet intent', {
    path: '/',
    location: 'browse card',
  })
  await event('before', -24, 'click browse contract', { path: '/' })
  const { arm, daily, reads, options } = await report()
  assert.equal(arm.entrants, 2)
  assert.equal(arm.assignment_conflicts, 1)
  assert.equal(arm.returned, 1)
  assert.equal(arm.signups_1d, 2)
  assert.equal(daily.length, 2)
  assert.equal(daily[1].signups, 2)
  assert.equal(reads.length, 11)
  let cursor = Date.parse(launch)
  for (const { values, rows } of reads) {
    assert.equal(Date.parse(values[0]), cursor)
    cursor = Date.parse(values[1])
    assert.equal(cursor % day, 0)
    assert.ok(cursor - Date.parse(values[0]) <= day)
    assert.ok(rows.every((row) => row.browser_id !== 'before'))
  }
  assert.equal(cursor, Date.parse(end) + 7 * day)
  assert.equal(options.statement_timeout, 120000)
  assert.equal(options.query_timeout, 125000)
})

test('a partial last day keeps immature entrants and clips follow-up at as-of', async () => {
  await expose('first')
  await expose('recent', 24)
  await expose('later', 26)
  await event('recent', 24.5, 'home bet press', {
    experiment: home.HOME_EXPERIMENT,
  })
  const { arm, reads } = await report({ until: null, now: at(25) })
  assert.equal(reads.at(-1).values[1], at(25))
  assert.equal(arm.entrants, 2)
  assert.equal(arm.mature_1d, 1)
  assert.equal(arm.mature_2d, 0)
  assert.equal(arm.bet_presses, 0)
  assert.equal(arm.primary_rate, 'n/a')
})

test('the daily scans use time and account indexes', async () => {
  await expose('new')
  await signup('new')
  await db.exec(`
    insert into user_events (ts, name, data)
      select '2026-01-01', 'other', '{}' from generate_series(1, 10000);
    insert into users select n, '2026-01-01' from generate_series(1, 10000) n;
    insert into private_users select id, '{}' from users where id <> 'new';
    insert into contract_bets(user_id, created_time) select id, '2026-12-03' from users where id <> 'new';
    insert into contract_perp_events select id, '2026-12-04', 'open', '{}' from users;
    analyze user_events;
    analyze users;
    analyze private_users;
    analyze contract_bets;
    analyze contract_perp_events;
  `)
  const { plans, arm } = await report({ explain: true })
  assert.equal(arm.funded, 1)
  for (const index of [
    'user_events_ts',
    'users_created_time',
    'private_users_pkey',
    'contract_bets_user_id_created_time',
    'contract_perp_events_user_ts',
  ])
    assert.ok(
      plans.some((line) => line.includes(index)),
      index
    )
  // A merge join can use the same index while reading every private user.
  assert.ok(plans.some((line) => line.includes('Index Cond: (id = u.id)')))
  assert.equal(
    plans.filter(
      (line) => line.includes('Index Cond:') && line.includes('user_id = s.id')
    ).length,
    2
  )
})
