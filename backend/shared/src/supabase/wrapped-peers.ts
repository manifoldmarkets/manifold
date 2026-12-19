import { HOUSE_LIQUIDITY_PROVIDER_ID } from 'common/antes'
import { BANNED_TRADING_USER_IDS, BOT_USERNAMES } from 'common/envs/constants'
import type {
  WrappedMarketRef,
  WrappedMatch,
  WrappedPerson,
  WrappedStats,
} from 'common/wrapped'
import type { SupabaseDirectClient } from './init'

export const peerFilters = {
  excludedIds: [HOUSE_LIQUIDITY_PROVIDER_ID, ...BANNED_TRADING_USER_IDS],
  botNames: BOT_USERNAMES.map((name) => name.toLowerCase()),
}

// block-user updates both lists on the viewer's private row in one transaction.
// Apply the same checks at read time, even on a permanently stored prior year.
const eligible = `
  u.id <> $[user] and u.id <> all($[excludedIds]::text[])
  and not u.is_bot and u.data->>'isBot' is distinct from 'true'
  and lower(u.username) <> all($[botNames]::text[])
  and u.data->>'userDeleted' is distinct from 'true'
  and u.username !~ '^deleted_[A-Za-z0-9]{8}$'
  and u.data->>'isBannedFromPosting' is distinct from 'true'
  and not exists (
    select 1 from user_bans b where b.user_id = u.id and b.ban_type <> 'modAlert'
      and b.ended_at is null and (b.end_time is null or b.end_time > now())
  )
  and not exists (
    select 1 from private_users v where v.id = $[user] and
      (v.data->'blockedUserIds' ? u.id or v.data->'blockedByUserIds' ? u.id)
  )`

// Require a positive net so an ally can never also be a rival. Rank first,
// then skip ineligible profiles (bots, house, banned, deleted or blocked)
// before spending any of the 25 API checks. Each check reads at most the
// candidate's newest 1,000 period rows and judges the newest 200 qualifying
// bets among them. No qualifying bets in that window counts as human.
function winner(kind: 'ally' | 'rival') {
  const [primary, other, wins] =
    kind === 'ally'
      ? ['together', 'against', 'won_together']
      : ['against', 'together', 'won_against']
  const rank = 'net desc, markets desc, user_id'
  return `
  select jsonb_build_object('userId',candidate.user_id,'markets',candidate.markets,'wins',candidate.wins)
  from (
    select ranked.* from (
      select user_id, ${primary} - ${other} as net, ${primary} as markets, ${wins} as wins
      from tallies where ${primary} >= 10 and ${primary} > ${other}
      order by ${rank}
      offset 0
    ) ranked
    cross join lateral (
      select 1 from users u where u.id = ranked.user_id and ${eligible}
      limit 1
    ) person
    order by ${rank}
    limit 25
  ) candidate
  where (
    select 2 * count(*) filter (where recent.is_api) <= count(*)
    from (
      select latest.is_api from (
        select b.is_api, b.created_time, b.bet_id,
          b.is_redemption is not true and b.amount <> 0 and abs(b.amount) < 'Infinity'::numeric
            and b.data->>'isAutoRedemption' is distinct from 'true' as qualifies
        from contract_bets b where b.user_id = candidate.user_id
          and b.created_time >= $[start] and b.created_time < $[end]
        order by b.created_time desc, b.bet_id desc
        limit 1000
      ) latest
      where latest.qualifies
      order by latest.created_time desc, latest.bet_id desc
      limit 200
    ) recent
  )
  order by ${rank}
  limit 1`
}

const netPosition = `coalesce(total_shares_yes,0) <> coalesce(total_shares_no,0)
    and abs(coalesce(total_shares_yes,0) - coalesce(total_shares_no,0)) < 'Infinity'::numeric`

// 'settled' already covers the viewer's whole-market metrics, including flat
// P&L and positions opened before the year. Retain only the viewer's side and
// result per eligible market, never a persistent map of other participants.
export const peerCtes = `
new_positions as materialized (
  select contract_id, coalesce(total_shares_yes,0) > coalesce(total_shares_no,0) as yes, resolution = 'YES' as resolved_yes
  from settled
  where outcome_type = 'BINARY' and resolution in ('YES','NO')
    and ${netPosition}
),
positions as materialized (
  select coalesce(state->'positions','{}') || coalesce((
    select jsonb_object_agg(contract_id,jsonb_build_object('yes',yes,'won',yes = resolved_yes))
    from new_positions),'{}') as markets,
    exists(select from new_positions) as changed
  from prior
),
tallies as materialized (
  select p.user_id,
    count(*) filter (where p.yes = mine.yes) as together,
    count(*) filter (where p.yes <> mine.yes) as against,
    count(*) filter (where p.yes = mine.yes and mine.won) as won_together,
    count(*) filter (where p.yes <> mine.yes and mine.won) as won_against
  from positions
  cross join lateral jsonb_each(positions.markets) m
  cross join lateral jsonb_to_record(m.value) as mine(yes boolean, won boolean)
  cross join lateral (
    select user_id, coalesce(total_shares_yes,0) > coalesce(total_shares_no,0) as yes from user_contract_metrics
    where contract_id = m.key and answer_id is null and user_id <> $[user]
      and ${netPosition}
    offset 0
  ) p
  where positions.changed
  group by p.user_id
)`

// When no new relevant market resolved, neither the peer scan nor the two
// rankings run. This also avoids repeating the API checks on ordinary opens.
export const peerColumns = `
  case when positions.changed then (${winner(
    'ally'
  )}) else stats->'ally' end as ally,
  case when positions.changed then (${winner(
    'rival'
  )}) else stats->'rival' end as rival`

type Identity = Pick<WrappedPerson, 'username' | 'name' | 'avatarUrl'> & {
  id: string
}

// Works on stored stats (market ids only) and on read stats alike: only the
// ally and rival change.
export async function withWrappedPeers<
  Stats extends WrappedStats<WrappedMatch, WrappedMarketRef>
>(
  pg: SupabaseDirectClient,
  user: string,
  stats: Stats
): Promise<
  Omit<Stats, 'ally' | 'rival'> & Pick<WrappedStats, 'ally' | 'rival'>
> {
  const ids = [stats.ally?.userId, stats.rival?.userId].filter(
    (id): id is string => !!id
  )
  if (!ids.length) return { ...stats, ally: null, rival: null }
  const people = await pg.manyOrNone<Identity>(
    `
    select u.id, u.name, u.username, coalesce(u.data->>'avatarUrl','') as "avatarUrl"
    from users u where u.id = any($[ids]::text[]) and ${eligible}`,
    { user, ids, ...peerFilters }
  )
  const resolve = (match: WrappedMatch | null) => {
    const person = people.find((p) => p.id === match?.userId)
    if (!person || !match) return null
    const { username, name, avatarUrl } = person
    return { ...match, username, name, avatarUrl }
  }
  return { ...stats, ally: resolve(stats.ally), rival: resolve(stats.rival) }
}
