import { PGlite } from '@electric-sql/pglite'
import { Contract } from 'common/contract'
import { DAY_MS } from 'common/util/time'
import {
  computeContractScores,
  getPerpDailyPriceChanges,
  getTodayDiscussion,
  mergeCounts,
  PERP_PREVIOUS_PRICES_SQL,
  POSTS_TO_SCORE_SQL,
} from './importance-score'
import { pgp, SupabaseDirectClient } from './supabase/init'

const now = Date.UTC(2026, 9, 19)
const market = {
  id: 'c1',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  createdTime: now - 10 * DAY_MS,
  closeTime: now + 60 * DAY_MS,
  lastUpdatedTime: now - DAY_MS,
  isResolved: false,
  prob: 0.5,
  probChanges: { day: 0, week: 0, month: 0 },
  volume: 1000,
  volume24Hours: 10,
  uniqueBettorCount: 10,
  visibility: 'public',
} as unknown as Contract

const importance = (discussionToday: number) =>
  computeContractScores(now, market, discussionToday, 0, 0, 0, 0, 0, false)
    .importanceScore

test('discussion counts add per market and ignore non-finite counts', () => {
  expect(
    mergeCounts(
      [
        ['a', 2],
        ['b', 1],
      ],
      [
        ['a', 3],
        ['c', NaN],
      ]
    )
  ).toEqual({ a: 5, b: 1 })
})

test('comments, Yaps and shares use one distinct participant count per market', async () => {
  const pg = {
    manyOrNone: jest.fn().mockResolvedValue([
      { contract_id: 'c1', n: 3 },
      { contract_id: 'c2', n: 1 },
    ]),
  } as unknown as SupabaseDirectClient
  expect(await getTodayDiscussion(pg)).toEqual({ c1: 3, c2: 1 })
  expect(pg.manyOrNone).toHaveBeenCalledTimes(1)
})

test('a Yap raises importance exactly as much as a comment', () => {
  expect(importance(1)).toBeGreaterThan(importance(0))
  const [comment, yap] = [mergeCounts([['c1', 1]]), mergeCounts([['c1', 1]])]
  expect(importance(comment.c1)).toBe(importance(yap.c1))
  expect(importance(3)).toBeGreaterThan(importance(1))
})

// A perp's importance uses how far its price moved in a day, so each scoring
// run reads every feed's price as of a day ago. `select distinct on (feed_id)`
// read each feed's whole history to find that one row. The lookup now takes
// one row per feed from the (feed_id, ts) index.
describe("perp feeds' prices as of a cutoff", () => {
  const cutoff = Date.UTC(2026, 11, 16)
  // The statement before this change.
  const OLD_SQL = `select distinct on (feed_id) feed_id, price
     from oracle_prices
     where feed_id = any($1)
       and ts <= millis_to_ts($2)
     order by feed_id, ts desc`
  const feeds = ['btc-usd', 'spyx-usd', 'new-feed', 'no-such-feed']

  let db: PGlite
  const query = async (sql: string, params: unknown) => {
    const { rows } = await db.query<{ feed_id: string; price: string }>(
      pgp.as.format(sql, params)
    )
    return rows
  }
  const byFeed = (rows: { feed_id: string; price: string }[]) =>
    Object.fromEntries(rows.map((row) => [row.feed_id, Number(row.price)]))

  beforeAll(async () => {
    db = new PGlite()
    await db.exec(`
      create function millis_to_ts(millis bigint) returns timestamptz
        language sql immutable as $$ select to_timestamp(millis / 1000.0) $$;
      create table oracle_prices (
        feed_id text not null, ts timestamptz not null, price numeric not null,
        primary key (feed_id, ts)
      );
    `)
    const at = (minutes: number) => new Date(cutoff + minutes * 60_000)
    const prices: [string, number, number][] = [
      ['btc-usd', -3000, 90_000],
      ['btc-usd', -1, 100_000],
      // Exactly at the cutoff: the price as of then.
      ['btc-usd', 0, 101_000],
      ['btc-usd', 1, 105_000],
      ['spyx-usd', -500, 600],
      ['spyx-usd', 30, 610],
      // Started after the cutoff: no price as of then.
      ['new-feed', 5, 12],
      // Not asked for.
      ['eth-usd', -5, 4000],
    ]
    for (const [feed, minutes, price] of prices)
      await db.query(`insert into oracle_prices values ($1, $2, $3)`, [
        feed,
        at(minutes),
        price,
      ])
  })

  afterAll(async () => {
    await db.close()
  })

  test("takes each feed's latest price at or before the cutoff", async () => {
    expect(
      byFeed(await query(PERP_PREVIOUS_PRICES_SQL, [feeds, cutoff]))
    ).toEqual({ 'btc-usd': 101_000, 'spyx-usd': 600 })
  })

  test('returns what the old statement returned', async () => {
    for (const asOf of [cutoff, cutoff - 60_000, cutoff + DAY_MS, 0]) {
      expect(
        byFeed(await query(PERP_PREVIOUS_PRICES_SQL, [feeds, asOf]))
      ).toEqual(byFeed(await query(OLD_SQL, [feeds, asOf])))
    }
  })

  test('reads one row per feed from the (feed_id, ts) index', async () => {
    await db.exec('set enable_seqscan = off; set enable_bitmapscan = off;')
    try {
      const { rows } = await db.query<{ 'QUERY PLAN': string }>(
        'explain ' + pgp.as.format(PERP_PREVIOUS_PRICES_SQL, [feeds, cutoff])
      )
      const plan = rows.map((row) => row['QUERY PLAN']).join('\n')
      expect(plan).toContain('Index Scan Backward using oracle_prices_pkey')
      expect(plan).toContain('Limit')
    } finally {
      await db.exec('reset enable_seqscan; reset enable_bitmapscan;')
    }
  })

  test('getPerpDailyPriceChanges turns them into log price changes', async () => {
    const pg = {
      manyOrNone: (sql: string, params: unknown) => query(sql, params),
    } as unknown as Parameters<typeof getPerpDailyPriceChanges>[0]
    const perp = (id: string, oracleFeedId: string, oraclePrice: number) =>
      ({ id, mechanism: 'perp', oracleFeedId, oraclePrice } as Contract)
    const changes = await getPerpDailyPriceChanges(
      pg,
      [perp('btc', 'btc-usd', 111_100), perp('new', 'new-feed', 12), market],
      cutoff
    )
    expect(Object.keys(changes).sort()).toEqual(['btc', 'new'])
    expect(changes.btc).toBeCloseTo(Math.log(111_100 / 101_000), 10)
    // No price a day ago: no change to score.
    expect(changes.new).toBe(0)
  })
})

// The posts to score used to be found by joining every post to all its comments
// and reactions, then removing the duplicate posts.
test('the posts to score are the ones the old statement found', async () => {
  const OLD_SQL = `
    SELECT DISTINCT p.id, p.data, p.importance_score, p.boosted
    FROM old_posts p
    LEFT JOIN old_post_comments c ON p.id = c.post_id
    LEFT JOIN user_reactions r ON p.id = r.content_id AND r.content_type = 'post'
    WHERE p.visibility = 'public'
      AND (
        p.created_time > now() - interval '1 month' OR
        c.created_time > now() - interval '1 month' OR
        r.created_time > now() - interval '1 month'
      )`
  const db = new PGlite()
  await db.exec(`
    create table old_posts (id text primary key, visibility text,
      created_time timestamptz, data jsonb not null default '{}',
      importance_score numeric not null default 0.3,
      boosted boolean not null default false);
    create table old_post_comments (post_id text, created_time timestamptz,
      data jsonb default '{}');
    create table user_reactions (content_id text, content_type text,
      created_time timestamptz);
    insert into old_posts
    select id, visibility, now() - days * interval '1 day' from (values
      ('new', 'public', 1), ('old', 'public', 90),
      ('commented', 'public', 90), ('liked', 'public', 90),
      ('busy', 'public', 90), ('comment-deleted', 'public', 90),
      ('old-activity', 'public', 90), ('undated-comment', 'public', 90),
      ('comment-liked', 'public', 90), ('unlisted', 'unlisted', 1),
      ('undated', 'public', null)
    ) as v (id, visibility, days);
    insert into old_post_comments
    select id, now() - days * interval '1 day' from (values
      ('commented', 2), ('busy', 3), ('busy', 4), ('busy', 80),
      ('comment-deleted', 5), ('old-activity', 60), ('undated-comment', null),
      ('unlisted', 1)
    ) as v (id, days);
    update old_post_comments set data = '{"deleted": true}'
      where post_id = 'comment-deleted';
    insert into user_reactions
    select id, type, now() - days * interval '1 day' from (values
      ('liked', 'post', 2), ('busy', 'post', 1), ('busy', 'post', 2),
      ('old-activity', 'post', 60), ('comment-liked', 'comment', 1)
    ) as v (id, type, days);`)
  const posts = async (sql: string) =>
    (await db.query<{ id: string }>(sql)).rows.sort((a, b) =>
      a.id.localeCompare(b.id)
    )
  try {
    const found = await posts(POSTS_TO_SCORE_SQL)
    expect(found.map((post) => post.id)).toEqual([
      'busy',
      'comment-deleted',
      'commented',
      'liked',
      'new',
    ])
    expect(found).toEqual(await posts(OLD_SQL))
    await db.exec('delete from old_posts')
    expect(await posts(POSTS_TO_SCORE_SQL)).toEqual([])
  } finally {
    await db.close()
  }
})
