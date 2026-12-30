import { keyBy, orderBy } from 'lodash'

import { APIHandler } from 'api/helpers/endpoint'
import { aiBoardFrameTimes, aiBoardHistory } from 'common/ai-board'
import {
  COMMODITY_ADDITIONS,
  COMMODITY_EXCLUSIONS,
  COMMODITY_TOPICS,
  CommoditiesData,
  CommodityMarket,
  commoditySeries,
} from 'common/commodities'
import { MULTI_CPMM_MECHANISMS_SQL } from 'common/contract'
import { HIDE_FROM_NEW_USER_SLUGS } from 'common/envs/constants'
import { DAY_MS } from 'common/util/time'
import {
  SupabaseDirectClient,
  createSupabaseDirectClient,
} from 'shared/supabase/init'
import { log } from 'shared/utils'
import { getBrowseClicks, topicCache } from './topic-cache'
import { createTopicHistory } from './topic-history'

const history = createTopicHistory('get-commodities')

export const getCommodities: APIHandler<'get-commodities'> = topicCache(
  'get-commodities',
  (now) => buildCommodities(createSupabaseDirectClient(), now)
)

type Row = {
  id: string
  question: string
  created: number
  traders: number
  prob: number | null
  opening: number | null
  week: number | null
}

const validProb = (p: number | null): p is number =>
  p !== null && Number.isFinite(p) && p >= 0 && p <= 1

export async function buildCommodities(
  pg: SupabaseDirectClient,
  now: number
): Promise<CommoditiesData> {
  const rows = await pg.manyOrNone<Row>(
    `select id, question,
      (extract(epoch from created_time)*1000)::float8 as created,
      coalesce(unique_bettor_count,0)::int as traders,
      case when outcome_type='BINARY' then (data->>'prob')::float8 end as prob,
      case when outcome_type='BINARY' then (data->>'initialProbability')::float8 end as opening,
      case when outcome_type='BINARY' then (data->'probChanges'->>'week')::float8 end as week
    from contracts
    where (group_slugs && $1::text[] or id=any($2::text[]))
      and not (coalesce(group_slugs,'{}') && $3::text[])
      and not (id=any($4::text[]))
      and visibility='public' and not deleted and token='MANA'
      and resolution_time is null and (close_time is null or close_time>now())
      and (coalesce(home_page_score_adjustment,0)>=0 or home_page_score_adjustment_expires_at<=now())
      and ((outcome_type='BINARY' and mechanism='cpmm-1')
        or (outcome_type in ('MULTIPLE_CHOICE','MULTI_NUMERIC','NUMBER','DATE')
          and mechanism in ${MULTI_CPMM_MECHANISMS_SQL}))
    order by unique_bettor_count desc nulls last, created_time desc, id`,
    [
      COMMODITY_TOPICS,
      COMMODITY_ADDITIONS,
      HIDE_FROM_NEW_USER_SLUGS,
      COMMODITY_EXCLUSIONS,
    ]
  )
  const markets = rows.map(
    ({ id, question, traders, prob, created, week }): CommodityMarket => {
      const change =
        week !== null &&
        Number.isFinite(week) &&
        Math.abs(week) <= 1 &&
        now - created >= 7 * DAY_MS &&
        validProb(prob)
          ? Math.round(100 * week)
          : undefined
      return {
        id,
        question,
        traders,
        prob: validProb(prob) ? prob : undefined,
        week: change || undefined,
      }
    }
  )
  const series = commoditySeries(markets).flatMap((s) =>
    s.cells.map((p) => ({ contractId: p.market.id }))
  )
  // First peak-oil questions opened in January 2024. Each grid trims its
  // own leading empty months in the browser.
  const times = aiBoardFrameTimes(now).filter((t) => t >= Date.UTC(2024, 1))
  const [past, clicks] = await Promise.all([
    series.length ? history.getPastProbs(pg, series, times, now) : undefined,
    rows.length
      ? getBrowseClicks(
          pg,
          rows.map((r) => r.id)
        ).catch((error) => {
          log.error('get-commodities browse clicks failed', {
            error: String(error),
          })
          return []
        })
      : [],
  ])
  const byId = keyBy(rows, 'id')
  // Compare opens in the last day to the preceding seven-day daily average.
  const trending = orderBy(
    clicks.filter((c) => 7 * c.day > c.prior),
    [(c) => 7 * c.day - c.prior, 'contract_id'],
    ['desc', 'asc']
  )
    .slice(0, 6)
    .map((c) => c.contract_id)
  return {
    asOf: now,
    times: past ? times : [],
    trending,
    markets: markets.map((m) => {
      const probs = past?.get(m.id)
      if (!probs) return m
      const row = byId[m.id]
      return {
        ...m,
        history: aiBoardHistory(
          times,
          { createdTime: row.created },
          probs,
          row.opening ?? undefined
        ),
      }
    }),
  }
}
