import { groupBy, sortBy } from 'lodash'

import {
  Contract,
  isMultiCpmm,
  MULTI_CPMM_MECHANISMS_SQL,
  nativeContractColumnsArray,
} from 'common/contract'
import { HIDE_FROM_NEW_USER_SLUGS } from 'common/envs/constants'
import {
  HOME_CANDIDATES_PER_RANKING,
  HOME_IMPORTANCE_BASE,
  HOME_MIN_HOURS_TO_CLOSE,
  HOME_MIN_TRADERS_TODAY_FEATURED,
  HOME_MIN_TRADERS_TODAY_TAB,
  HOME_MIN_TRADERS_TOTAL_FEATURED,
  HOME_MIN_TRADERS_TOTAL_MOVER,
  HOME_MIN_TRADERS_TOTAL_TAB,
  HOME_MOVER_BASE,
  HOME_PERSONAL_QUESTION_PATTERN,
  HOME_REPLAY_ACTIVITY_LIMIT,
  HOME_SAME_STORY_SIMILARITY,
  HOME_TAB_GROUP_IDS,
} from 'common/home/home-config'
import type { HomeCandidate, SimilarityLookup } from 'common/home/select-home'
import { convertAnswer, convertContract } from 'common/supabase/contracts'
import { DAY_MS, HOUR_MS } from 'common/util/time'
import { SupabaseTransaction } from 'shared/supabase/init'
import { officialSportsGameSql } from 'shared/supabase/official-sports-game'
import {
  from,
  join,
  leftJoin,
  renderSql,
  select,
  withClause,
} from 'shared/supabase/sql-builder'

const HOME_TAB_FALLBACK_BASE = 20_000

const tradersSql = (fallback = false) => `
  recent_trades as (
    select contract_id, user_id
    from contract_bets
    where created_time >= $(start) and created_time < $(end)
      and coalesce(is_api, false) = false and not is_redemption and amount <> 0
    union all
    select contract_id, user_id
    from contract_perp_events
    where ts >= $(start) and ts < $(end) and user_id is not null
      and event_type in ('open', 'add', 'close')
      and data->>'isApi' is distinct from 'true'
      and data->>'reason' is distinct from 'resolve-market'
      -- The open leg counts a flip. Match the participation index.
      and data->>'reason' is distinct from 'flip'
  ), traders as (
    select contract_id, count(*)::int as today
    from (
      select distinct contract_id, user_id from recent_trades
      ${fallback ? 'where contract_id in (select id from pool)' : ''}
    ) t
    -- Keep the lookup on users_pkey, with one probe per trader and market.
    join lateral (
      select 1 from users u where u.id = t.user_id and not u.is_bot offset 0
    ) human on true
    group by contract_id
  )`

// Replay keeps same-day resolutions for skip reasons and gets its adjustment
// from the audit log. Both live queries read the same unexpired adjustment.
const scopedSql = (replay: boolean) => `
  scoped as not materialized (
    select c.*, (c.close_time is null or c.close_time > $(cutoff)) as closes_later
      ${
        replay
          ? ''
          : ', case when c.home_page_score_adjustment_expires_at > $(end) then c.home_page_score_adjustment end as adjustment'
      }
    from contracts c
    where c.visibility = 'public' and not c.deleted and c.token = 'MANA'
      ${
        replay
          ? 'and c.created_time < $(end) and (c.resolution_time is null or c.resolution_time >= $(start))'
          : 'and c.resolution_time is null'
      }
  )`

const importantSql = (replay: boolean) => `
  important as (
    select id from scoped where closes_later
      ${
        replay
          ? 'and (resolution_time is null or resolution_time >= $(end))'
          : ''
      }
    order by importance_score desc, id collate "C"
    limit $(importanceBase)
  )`

// A moderator can clear or replace a push. For replay, read the latest action
// before midnight so a later edit cannot affect an earlier day.
const replayBaseSql = `
  latest_actions as (
    select distinct on (contract_id) contract_id as id,
      (data->>'homePageScoreAdjustment')::numeric as adjustment,
      (data->>'homePageScoreAdjustmentExpiresAt')::bigint as expires
    from audit_events
    where name = 'admin update market home page score adjustment'
      and created_time < $(end)
    order by contract_id, created_time desc, audit_events.id desc
  ), pushes as (
    select id, adjustment from latest_actions
    where expires > $(endMs) and adjustment <> 0
  ), base as materialized (
    select contract_id as id from traders
    union select id from important
    union select id from pushes
  )`

// Skip markets outside every candidate pass before classification. The same
// eligibility and ranking rules still apply within the base. Movers, perps and
// pushes share one scan because daily_score and push expiry have no index.
const liveBaseSql = `
  live_extras as materialized (
    select * from (
      select id, daily_score, closes_later and unique_bettor_count >= $(moverTotal) as mover,
        outcome_type, adjustment
      from scoped
    ) s where mover or outcome_type = 'PERP' or adjustment <> 0
  ), base as materialized (
    select contract_id as id from traders
    union select id from important
    union select id from live_extras where outcome_type = 'PERP' or adjustment <> 0
    union
    (select id from live_extras where mover
      order by daily_score desc, id collate "C" limit $(moverBase))
  )`

const classificationSql = `c.id, c.unique_bettor_count, c.importance_score, c.freshness_score,
      c.daily_score, c.outcome_type, coalesce(adjustment > 0, false) as pushed_up,
      case
        when c.resolution_time < $(end) then 'resolved that day'
        when not c.closes_later then $(closingReason)
        when exists (
          select 1 from group_contracts gc
          join groups g on g.id = gc.group_id
          where gc.contract_id = c.id and g.slug = any($(hidden))
        ) then 'hidden topic'
        when ${officialSportsGameSql('c')} then 'official sports game'
        when adjustment < 0 then 'pushed down'
        when c.question ~* $(personalQuestion) then 'personal question'
      end as reason`

const candidateSql = (replay: boolean) => `
  classified as (
    select ${classificationSql}, coalesce(t.today, 0) as today
    from base b
    join scoped c on c.id = b.id
    left join traders t on t.contract_id = c.id
    ${replay ? 'left join pushes on pushes.id = c.id' : ''}
  ), eligible as (
    select * from classified where reason is null
  ), featured_pool as (
    (select id from eligible
      where today >= $(featuredToday) and unique_bettor_count >= $(featuredTotal)
      order by pushed_up desc, today desc, importance_score desc, id collate "C"
      limit $(pool))
    union
    (select id from eligible
      where today < $(featuredToday) or unique_bettor_count < $(featuredTotal)
      order by importance_score desc, id collate "C"
      limit $(pool))
  )`

// Probe group_contracts by the bounded base IDs and match individual group
// IDs by equality, avoiding a scan of every group in each tab. Rank the two
// passes separately so similar active markets leave room for less active ones.
const livePoolSql = `
  topics as (
    select tab, jsonb_array_elements_text($(topics:json)::jsonb -> tab) as group_id
    from unnest($(tabs)) as tab
  ), memberships as (
    select gc.contract_id, array_agg(distinct t.tab) as tabs
    from topics t
    join group_contracts gc on gc.group_id = t.group_id
    where gc.contract_id = any(array(select id from base))
    group by gc.contract_id
  ), tab_ranks as (
    select e.id, row_number() over (
      partition by tab, (e.today >= $(tabToday))
      order by e.importance_score desc, e.id collate "C"
    ) as rank
    from eligible e
    left join memberships m on m.contract_id = e.id
    cross join lateral unnest(array_prepend('trending', m.tabs)) as tab
    where e.unique_bettor_count >= $(tabTotal)
  ), pool as (
    select id from featured_pool
    union
    (select id from eligible where unique_bettor_count >= $(moverTotal)
      order by daily_score desc, id collate "C" limit $(pool))
    union
    (select id from eligible where outcome_type = 'PERP'
      order by today desc, importance_score desc, id collate "C" limit $(pool))
    union
    select id from tab_ranks where rank <= $(pool)
  )`

const replayPoolSql = `
  pool as (
    select id from featured_pool
    union
    (select id from classified where today > 0 or pushed_up
      order by pushed_up desc, today desc, importance_score desc, id collate "C"
      limit $(replayPool))
  )`

type CandidateRow = HomeCandidate & {
  question?: string
  ineligibleReason: string | null
}

const candidateColumns = `c.id, c.unique_bettor_count as "tradersTotal",
       c.importance_score as "importanceScore", c.freshness_score as "freshnessScore",
       c.daily_score as "dailyScore", c.pushed_up as "pushedUp",
       c.outcome_type as "outcomeType"`

const candidateParams = (end: number) => ({
  start: new Date(end - DAY_MS),
  end: new Date(end),
  endMs: end,
  cutoff: new Date(end + HOME_MIN_HOURS_TO_CLOSE * HOUR_MS),
  closingReason: `closes within ${HOME_MIN_HOURS_TO_CLOSE} hours`,
  personalQuestion: `\\m${HOME_PERSONAL_QUESTION_PATTERN}\\M`,
  hidden: HIDE_FROM_NEW_USER_SLUGS,
  pool: HOME_CANDIDATES_PER_RANKING,
  tabTotal: HOME_MIN_TRADERS_TOTAL_TAB,
})

export async function getHomeCandidates(
  pg: SupabaseTransaction,
  replayEnd?: number,
  liveEnd = Date.now()
) {
  const replay = replayEnd !== undefined
  return pg.manyOrNone<CandidateRow>(
    renderSql(
      withClause(tradersSql()),
      withClause(scopedSql(replay)),
      withClause(importantSql(replay)),
      withClause(replay ? replayBaseSql : liveBaseSql),
      withClause(candidateSql(replay)),
      withClause(replay ? replayPoolSql : livePoolSql),
      select(candidateColumns),
      select('c.today as "tradersToday", c.reason as "ineligibleReason"'),
      select(
        replay
          ? 'q.question, array[]::text[] as "tabKeys"'
          : 'coalesce(m.tabs, array[]::text[]) as "tabKeys"'
      ),
      // Only inspect probability history for the bounded candidate pool.
      select(`case
        when q.outcome_type = 'BINARY' and q.created_time <= $(start)
          then (q.data #>> '{probChanges,day}')::numeric
        when q.mechanism in ${MULTI_CPMM_MECHANISMS_SQL}
          then (select max(abs(a.prob_change_day)) from answers a
                where a.contract_id = q.id and a.resolution is null)
      end as "dayChange"`),
      from('pool p'),
      join('classified c on c.id = p.id'),
      join('contracts q on q.id = p.id'),
      ...(!replay ? [leftJoin('memberships m on m.contract_id = p.id')] : [])
    ),
    {
      ...candidateParams(replayEnd ?? liveEnd),
      tabs: Object.keys(HOME_TAB_GROUP_IDS),
      topics: HOME_TAB_GROUP_IDS,
      importanceBase: HOME_IMPORTANCE_BASE,
      moverBase: HOME_MOVER_BASE,
      featuredToday: HOME_MIN_TRADERS_TODAY_FEATURED,
      featuredTotal: HOME_MIN_TRADERS_TOTAL_FEATURED,
      moverTotal: HOME_MIN_TRADERS_TOTAL_MOVER,
      tabToday: HOME_MIN_TRADERS_TODAY_TAB,
      replayPool: HOME_REPLAY_ACTIVITY_LIMIT,
    }
  )
}

type SimilarityPair = { a: string; b: string; similarity: number }

const similarityPairsSql = `
  select a.contract_id as a, b.contract_id as b, 1 - (a.embedding <=> b.embedding) as similarity
  from vectors a join vectors b on a.contract_id < b.contract_id
  where 1 - (a.embedding <=> b.embedding) >= $(threshold)`

function similarityLookup(pairs: readonly SimilarityPair[]): SimilarityLookup {
  const scores = new Map<string, Map<string, number>>()
  for (const { a, b, similarity } of pairs) {
    const row = scores.get(a) ?? new Map<string, number>()
    row.set(b, similarity)
    scores.set(a, row)
  }
  return (a, b) => scores.get(a)?.get(b) ?? scores.get(b)?.get(a)
}

export async function getHomeSimilarities(
  pg: SupabaseTransaction,
  candidates: readonly CandidateRow[]
): Promise<SimilarityLookup> {
  const ids = candidates.filter((c) => !c.ineligibleReason).map((c) => c.id)
  const pairs = await pg.manyOrNone<SimilarityPair>(
    `with vectors as materialized (
       select contract_id, embedding from contract_embeddings where contract_id = any($(ids)::text[])
     )
     ${similarityPairsSql}`,
    { ids, threshold: HOME_SAME_STORY_SIMILARITY }
  )
  return similarityLookup(pairs)
}

// Bound the importance walk before probing membership. OFFSET 0 keeps EXISTS
// correlated so the planner cannot turn it into a scan of entire groups.
// Apply the smaller limit only after all exclusions, then count bets and
// compare embeddings only for the tab being re-picked.
const fallbackPoolSql = `
  ranked as (
    select * from scoped where closes_later and unique_bettor_count >= $(tabTotal)
    order by importance_score desc, id collate "C"
    limit $(fallbackBase)
  ), classified as (
    select ${classificationSql}
    from ranked c
    where exists (
      select 1 from group_contracts gc
      where gc.contract_id = c.id and gc.group_id = any($(groupIds)::text[])
      offset 0
    )
  ), pool as materialized (
    select ${candidateColumns}
    from classified c where c.reason is null
    order by c.importance_score desc, c.id collate "C"
    limit $(pool)
  )`

export async function getHomeTabFallback(
  pg: SupabaseTransaction,
  tab: keyof typeof HOME_TAB_GROUP_IDS,
  end: number,
  existingIds: string[]
) {
  const { candidates, pairs } = await pg.one<{
    candidates: HomeCandidate[]
    pairs: SimilarityPair[]
  }>(
    renderSql(
      withClause(scopedSql(false)),
      withClause(fallbackPoolSql),
      withClause(tradersSql(true)),
      withClause(`candidates as (
        select c.*, coalesce(t.today, 0) as "tradersToday",
          array[$(tab)] as "tabKeys"
        from pool c left join traders t on t.contract_id = c.id
      ), vectors as materialized (
        select contract_id, embedding, not (contract_id = any($(existingIds)::text[])) as is_new
        from contract_embeddings
        where contract_id in (select id from pool union select unnest($(existingIds)::text[]))
      ), pairs as (
        ${similarityPairsSql} and (a.is_new or b.is_new)
      )`),
      select(
        "coalesce((select json_agg(c) from candidates c), '[]') as candidates"
      ),
      select("coalesce((select json_agg(p) from pairs p), '[]') as pairs")
    ),
    {
      ...candidateParams(end),
      tab,
      groupIds: HOME_TAB_GROUP_IDS[tab],
      fallbackBase: HOME_TAB_FALLBACK_BASE,
      existingIds,
      threshold: HOME_SAME_STORY_SIMILARITY,
    }
  )
  return { candidates, similarity: similarityLookup(pairs) }
}

// Use the same native columns and conversion as search. Drop the description
// in Postgres and only load the contracts that survived selection.
export async function getHomeContracts(pg: SupabaseTransaction, ids: string[]) {
  const contracts = await pg.map<Contract>(
    `select case when mechanism in ${MULTI_CPMM_MECHANISMS_SQL}
              then data - 'description' - 'answers'
              else data - 'description'
            end as data, $1:name
     from contracts where id = any($2::text[])`,
    [nativeContractColumnsArray.filter((column) => column !== 'data'), ids],
    convertContract
  )
  const multi = contracts.filter(isMultiCpmm)
  if (!multi.length) return contracts

  // Match the ranking query and keep resolved answers out of the payload.
  const answers = await pg.map(
    `select * from answers
     where contract_id = any($1::text[]) and resolution is null`,
    [multi.map((c) => c.id)],
    convertAnswer
  )
  const byContract = groupBy(answers, 'contractId')
  multi.forEach((contract) => {
    contract.answers = sortBy(byContract[contract.id] ?? [], 'index')
  })
  return contracts
}
