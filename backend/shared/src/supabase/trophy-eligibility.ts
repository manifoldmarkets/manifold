import { NET_WORTH_SNAPSHOT_MAX_AGE_HOURS } from 'common/trophies'

// Net Worth leaves out mana that other accounts sent this one (managrams,
// manalinks, bounty awards and cancelled bounties, which anyone can top up),
// so mana lent for a claim doesn't count (Tod, 17 Dec). A gift counts once a
// snapshot taken 7 days and an hour after it exists.
//
// A managram the account sent back to the same sender cancels that sender's
// receipts, up to their total and never below zero: a repaid loan isn't lent
// mana, and the snapshot's balance has already dropped by the repayment, so
// leaving the receipt out as well took it off twice. A send counts only once
// the snapshot holds it, which is a send made an hour or more before the
// snapshot's stamp: a snapshot can be a day old or more, and a later send
// would cancel a receipt the snapshot still holds. Mana sent to any other
// account cancels nothing.
export const NET_WORTH_MANAGRAM_WINDOW = `interval '7 days'`
const received = (
  categories: string[],
  since: string
) => `t.category in (${categories.map((c) => `'${c}'`).join(', ')})
  and t.token = 'M$' and t.amount > 0 and t.to_id <> t.from_id
  and t.created_time > ${since}`
const sentBack = (since: string, stamp: string) => `t.category = 'MANA_PAYMENT'
  and t.token = 'M$' and t.amount > 0 and t.to_id <> t.from_id
  and t.created_time > ${since}
  and t.created_time <= least(${stamp}, now()) - ${SNAPSHOT_READ_MARGIN}`

// Floor the sum in Postgres before a numeric can round up in JavaScript.
// One account at a time: the portfolio row is aliased uphl. The window runs
// back 7 days and an hour from the snapshot's stamp, so a receipt the
// snapshot holds stays out until a snapshot 7 days and an hour later. A
// changed row is stamped after its balances are read (15 to 90 seconds in
// four measured runs on prod), hence the extra hour; this assumes the stamp
// trails the read by under an hour, which the writer doesn't enforce. An
// unchanged row keeps its run's start time, before the read, which only
// reaches further back. A stale snapshot (which can't pay) looks back from
// 72 hours ago, and one stamped in the future from now. The fixed bound below
// keeps the scan to the account's last 241 hours of receipts on
// txns_to_created_time: without it, prod chose the category index and read
// 24k old bounty awards for one account (3.5 s). Sends are read the same way
// on txns_from_created_time.
const OLDEST_FRESH_SNAPSHOT = `now() - make_interval(hours => ${NET_WORTH_SNAPSHOT_MAX_AGE_HOURS})`
const SNAPSHOT_READ_MARGIN = `interval '1 hour'`
const SNAPSHOT_WINDOW_START = `least(greatest(uphl.last_calculated, ${OLDEST_FRESH_SNAPSHOT}), now()) - ${NET_WORTH_MANAGRAM_WINDOW} - ${SNAPSHOT_READ_MARGIN}`
const SNAPSHOT_SCAN_START = `${OLDEST_FRESH_SNAPSHOT} - ${NET_WORTH_MANAGRAM_WINDOW} - ${SNAPSHOT_READ_MARGIN}`
export const TROPHY_SNAPSHOT_NET_WORTH = `floor(uphl.balance + uphl.investment_value - coalesce((
  select sum(greatest(got.amount - coalesce(back.amount, 0), 0))
  from (
    select t.from_id as other_id, sum(t.amount) as amount from txns t
    where t.to_id = uphl.user_id
      and t.created_time > ${SNAPSHOT_SCAN_START}
      and ${received(
        ['MANA_PAYMENT', 'MANALINK', 'BOUNTY_AWARDED', 'BOUNTY_CANCELED'],
        SNAPSHOT_WINDOW_START
      )}
    group by t.from_id
  ) got
  left join (
    select t.to_id as other_id, sum(t.amount) as amount from txns t
    where t.from_id = uphl.user_id
      and t.created_time > ${SNAPSHOT_SCAN_START}
      and ${sentBack(SNAPSHOT_WINDOW_START, 'uphl.last_calculated')}
    group by t.to_id
  ) back on back.other_id = got.other_id), 0))`

// Every account at once (nightly ranks and peaks, which pay nothing). Left
// join this as recent_managrams on user_id, then use TROPHY_BULK_NET_WORTH.
// Bounty awards are left out here: they would scan 100k+ rows every night.
// Cancelled bounties are rare (819 rows on prod), so they stay in. Managrams
// sent back cancel their sender's receipts here too, by the same rule.
export const TROPHY_RECENT_MANAGRAMS_BY_USER = `select got.user_id,
    sum(greatest(got.amount - coalesce(back.amount, 0), 0)) as amount
  from (
    select t.to_id as user_id, t.from_id as other_id, sum(t.amount) as amount
    from txns t where ${received(
      ['MANA_PAYMENT', 'MANALINK', 'BOUNTY_CANCELED'],
      `now() - ${NET_WORTH_MANAGRAM_WINDOW}`
    )}
    group by t.to_id, t.from_id
  ) got
  left join (
    select t.from_id as user_id, t.to_id as other_id, sum(t.amount) as amount
    from txns t
    join user_portfolio_history_latest sender on sender.user_id = t.from_id
    where ${sentBack(
      `now() - ${NET_WORTH_MANAGRAM_WINDOW}`,
      'sender.last_calculated'
    )}
    group by t.from_id, t.to_id
  ) back on back.user_id = got.user_id and back.other_id = got.other_id
  group by got.user_id`
export const TROPHY_BULK_NET_WORTH = `floor(uphl.balance + uphl.investment_value
  - coalesce(recent_managrams.amount, 0))`

// No upper bound: now() is the transaction's start, and the portfolio job
// stamps rows with its own clock, so a row written a moment ago can be ahead.
export const TROPHY_FRESH_PORTFOLIO_FILTER = `uphl.last_calculated >=
  now() - make_interval(hours => ${NET_WORTH_SNAPSHOT_MAX_AGE_HOURS})`

// Shared by live trophy stats and nightly ranks. The users row is aliased as person.
// Rank exclusions apply only to holders, so they are checked separately.
const trophyPersonFilter = (at: string) => `not person.is_bot
  and person.id <> all($[bannedTradingIds]::text[])
  and not coalesce((person.data->>'userDeleted')::boolean, false)
  and not exists (
    select 1 from user_bans b
    where b.user_id = person.id and b.ended_at is null
      and (b.end_time is null or b.end_time > ${at}) and b.ban_type <> 'modAlert'
  )`

export const TROPHY_PERSON_FILTER = trophyPersonFilter('now()')
export const TROPHY_PERSON_FILTER_AS_OF = trophyPersonFilter(
  'coalesce($[asOf]::timestamptz, now())'
)

// Check visibility once per (author, comment), even for heavily liked comments.
export const trophyLikedCommentsQuery = (scope: 'user' | 'all') => `
  with liked_ids as materialized (
    select distinct r.content_owner_id, r.content_id
    from user_reactions r
    join users person on person.id = r.user_id
    where r.content_type = 'comment' and r.reaction_type = 'like'
      ${scope === 'user' ? 'and r.content_owner_id = $[userId]' : ''}
      and r.user_id <> r.content_owner_id and ${TROPHY_PERSON_FILTER}
  )
  select r.content_owner_id as user_id, count(*) as value
  from liked_ids r
  -- Only comments on public markets and posts count, where likes traded
  -- between two accounts can be seen and reported (Tod, 17 Dec).
  where exists (
    select 1 from contract_comments cc
    join contracts c on c.id = cc.contract_id
    where cc.comment_id = r.content_id and cc.user_id = r.content_owner_id
      and c.visibility = 'public' and not coalesce(c.deleted, false)
      and not coalesce((cc.data->>'deleted')::boolean, false)
      and not coalesce((cc.data->>'hidden')::boolean, false)
  ) or exists (
    select 1 from old_post_comments pc
    join old_posts p on p.id = pc.post_id
    where pc.user_id = r.content_owner_id and pc.comment_id = r.content_id
      and p.visibility = 'public'
      and not coalesce((pc.data->>'deleted')::boolean, false)
      and not coalesce((pc.data->>'hidden')::boolean, false)
  )
  group by r.content_owner_id`

export const TROPHY_NET_WORTH_PEAK_CONFLICT = `on conflict (user_id) do update set
  peak_net_worth = excluded.peak_net_worth, peak_time = excluded.peak_time
  where excluded.peak_net_worth > user_net_worth_peaks.peak_net_worth`
