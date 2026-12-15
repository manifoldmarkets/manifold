import { uniqBy } from 'lodash'

import { Bet, maker } from 'common/bet'
import {
  Contract,
  isMultiCpmmMechanism,
  MULTI_CPMM_MECHANISMS_SQL,
} from 'common/contract'
import {
  DAILY_TOPICS,
  DailyTopicStatus,
  qualifyingBuys,
  topicRotation,
  TOPIC_MIN_MARKETS,
} from 'common/daily-topic'
import { DAILY_TOPIC_QUEST_ENABLED, getPacificDayPeriod } from 'common/quest'
import { hasFullBonusAccess, User } from 'common/user'
import { awardQuestBonus, notifyQuestPayout } from './complete-quest-internal'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from './supabase/init'
import { getUser, log } from './utils'

type Selection = { slug: string | null; group_id: string | null }
type Reader = Pick<SupabaseDirectClient, 'oneOrNone' | 'one' | 'none'>

export async function selectDailyTopic(pg: Reader, periodStart: number) {
  const read =
    'select slug, group_id from daily_quest_topics where period_start = $1'
  const existing = await pg.oneOrNone<Selection>(read, [periodStart])
  if (existing) return existing

  // The lateral subquery stops at ten. The outer left join also pins a day
  // with no qualifying group. A separate read sees a concurrent winner.
  await pg.none(
    `insert into daily_quest_topics (period_start, slug, group_id)
     select $1, picked.slug, picked.id from (values (1)) seed(n)
     left join lateral (
       select g.slug, g.id
       from unnest($2::text[]) with ordinality as rotation(slug, pos)
       join groups g on g.slug = rotation.slug
       where exists (
         select 1 from group_contracts gc join contracts c on c.id = gc.contract_id
         where gc.group_id = g.id and c.token = 'MANA' and c.visibility = 'public'
           and not c.deleted and c.resolution is null
           and (c.close_time is null or c.close_time > now())
           and (c.mechanism = 'cpmm-1' or c.mechanism in ${MULTI_CPMM_MECHANISMS_SQL})
           and c.unique_bettor_count > 0
         offset $3 limit 1
       )
       order by rotation.pos limit 1
     ) picked on true
     on conflict (period_start) do nothing`,
    [
      periodStart,
      topicRotation(periodStart).map((t) => t.slug),
      TOPIC_MIN_MARKETS - 1,
    ]
  )
  return pg.one<Selection>(read, [periodStart])
}

// The row is immutable. Coalesce bursts of trades around midnight and
// cache only one date per instance. Failed reads must be retriable.
let cached: { start: number; selection: Promise<Selection> } | undefined
const dailyTopic = (pg: Reader, start: number) => {
  if (cached?.start === start) return cached.selection
  const selection = selectDailyTopic(pg, start).catch((error) => {
    if (cached?.start === start) cached = undefined
    throw error
  })
  cached = { start, selection }
  return selection
}

const eligible = (user: User) =>
  !user.isBot && !user.userDeleted && hasFullBonusAccess(user)

export async function getDailyTopicStatus(
  userId: string
): Promise<DailyTopicStatus | null> {
  if (!DAILY_TOPIC_QUEST_ENABLED) return null
  const pg = createSupabaseDirectClient()
  const user = await getUser(userId, pg)
  if (!user || !eligible(user)) return null
  const { periodStart, periodEnd } = getPacificDayPeriod()
  const { slug } = await dailyTopic(pg, periodStart)
  const topic = DAILY_TOPICS.find((t) => t.slug === slug)
  if (!topic) return null
  const complete = !!(await pg.oneOrNone(
    'select 1 from daily_topic_claims where user_id = $1 and period_start = $2',
    [userId, periodStart]
  ))
  return {
    name: topic.name,
    href: topic.page ?? '/topic/' + topic.slug,
    complete,
    periodEnd,
  }
}

export const isOpenTopicMarket = (c: Contract, at: number) =>
  c.visibility === 'public' &&
  c.token === 'MANA' &&
  !c.deleted &&
  !c.isResolved &&
  (c.mechanism === 'cpmm-1' || isMultiCpmmMechanism(c.mechanism)) &&
  (c.closeTime === undefined ||
    (Number.isFinite(c.closeTime) && c.closeTime > at))

// The server supplies the pre-trade contract and committed executions from
// one action. For resting orders only the new fill spent mana today.
export async function completeDailyTopicQuest(
  contract: Contract,
  bettor: User,
  bets: Bet[],
  makers: maker[] = []
) {
  if (!DAILY_TOPIC_QUEST_ENABLED) return
  const executions = [
    ...bets.filter(
      (b) => b.userId === bettor.id && b.contractId === contract.id
    ),
    ...makers
      .filter((m) => m.bet.contractId === contract.id)
      .map(({ bet, amount, shares, timestamp }) => ({
        ...bet,
        amount,
        shares,
        createdTime: timestamp,
      })),
  ]
  const purchases = uniqBy(
    qualifyingBuys(executions).filter((b) =>
      isOpenTopicMarket(contract, b.createdTime)
    ),
    (b) => JSON.stringify([b.userId, b.period.periodStart])
  )
  if (!purchases.length) return

  const pg = createSupabaseDirectClient()
  await Promise.all(
    purchases.map(async ({ userId, period }) => {
      try {
        const { group_id } = await dailyTopic(pg, period.periodStart)
        if (!group_id) return
        const qualifies = await pg.oneOrNone(
          `select 1 from group_contracts
         where group_id = $1 and contract_id = $2
           and not exists (select 1 from daily_topic_claims
             where user_id = $3 and period_start = $4)`,
          [group_id, contract.id, userId, period.periodStart]
        )
        if (!qualifies) return
        const user = userId === bettor.id ? bettor : await getUser(userId, pg)
        if (!user || !eligible(user)) return
        const reward = await awardQuestBonus(user, 'DAILY_TOPIC', period)
        if (reward?.txn)
          await notifyQuestPayout(
            user,
            'DAILY_TOPIC',
            reward.txn.id,
            reward.bonusAmount
          )
      } catch (error) {
        log.error('Daily topic reward failed', {
          userId,
          contractId: contract.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })
  )
}
