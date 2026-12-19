import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'

it('counts assigned users once, even on skips, and only scores fully observed windows', async () => {
  const db = new PGlite()
  try {
    const sql = readFileSync(
      resolve(__dirname, '../../scripts/welcome-guide-report.sql'),
      'utf8'
    ).replace(/now\(\)/g, "'2027-01-10Z'::timestamptz")
    await db.exec(`
      create table users(id text, created_time timestamptz, data jsonb default '{}');
      create table private_users(id text, data jsonb);
      create table user_events(user_id text, name text, ts timestamptz, data jsonb);
      create table contract_bets(user_id text,created_time timestamptz,amount int default 10,shares int default 12,
        is_api boolean default false, is_redemption boolean default false,data jsonb default '{}');
      insert into users(id,created_time) values ('a','2027-01-01Z'),('skip','2027-01-01Z'),
        ('b','2027-01-02Z'),('new','2027-01-09 23:00Z'),('missing','2027-01-05Z'),('excluded','2027-01-09 23:30Z');
      insert into users values ('bot','2027-01-01Z','{"isBot":true}');
      insert into private_users select id,jsonb_build_object('welcomeGuide',jsonb_build_object(
        'experiment','welcome-guides-v1','variant',case when id in ('b','new') then 'b' else 'a' end))
        from users where id <> 'missing';
      insert into user_events select id,'welcome guide return',created_time+h*interval '1 hour', data2
        from (select u.id, u.created_time,p.data->'welcomeGuide' as data2 from users u join private_users p on p.id=u.id) cohort
        cross join (values(24),(25),(168),(191)) v(h) where id='a';
      insert into user_events select id,'welcome screen: landed','2027-01-01Z',data->'welcomeGuide' from private_users where id='a';
      insert into user_events select id,'welcome guide return','2027-01-03Z',data->'welcomeGuide' from private_users where id='skip';
      insert into contract_bets(user_id,created_time) values ('a','2027-01-01Z'),('a','2027-01-01Z'),('skip','2027-01-02Z');
      insert into contract_bets values ('skip','2027-01-01Z',10,10,true,false,'{}'),
        ('skip','2027-01-01Z',10,10,false,true,'{}'), ('skip','2027-01-01Z',0,0,false,false,'{}'),
        ('b','2027-01-02Z',10,10,false,false,'{"fills":[{"amount":12,"timestamp":2000000000000},{"amount":"bad"}]}');
    `)
    const { rows } = await db.query(sql, ['2027-01-01Z', '2027-01-09 23:30Z'])
    expect(rows).toEqual([
      expect.objectContaining({
        arm: 'a',
        signups: 2,
        exposed: 1,
        bet_n: 2,
        bettors: 1,
        d1_returns: 1,
        d7_returns: 1,
      }),
      expect.objectContaining({
        arm: 'b',
        signups: 2,
        bet_n: 1,
        bettors: 0,
        d1_n: 1,
        d7_n: 1,
        d7_returns: 0,
      }),
      expect.objectContaining({
        arm: 'unassigned',
        signups: 1,
        d7_n: 0,
        d7_pct: null,
      }),
    ])
  } finally {
    await db.close()
  }
}, 30000)
