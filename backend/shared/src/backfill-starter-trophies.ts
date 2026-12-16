import {
  ALWAYS_EARNABLE_STARTER_TROPHY_IDS,
  HIDDEN_STARTER_STAT_KEYS,
  STARTER_TROPHIES_START_TIME,
  TROPHY_DEFINITIONS,
  TrophyMilestoneRef,
  getClaimableMilestones,
  requiresTrophyBackfill,
  starterTrophiesLaunched,
} from 'common/trophies'
import { getLaunchTrophyStats } from 'shared/starter-trophy-stats'
import { SupabaseDirectClient } from 'shared/supabase/init'

const backfillDefinitions = TROPHY_DEFINITIONS.filter(
  (def) =>
    requiresTrophyBackfill(def) &&
    !ALWAYS_EARNABLE_STARTER_TROPHY_IDS.includes(def.id)
)

// A launch copy preserves progress across retries. With --live we see
// progress at this account's turn.
export async function backfillStarterTrophies(
  pg: SupabaseDirectClient,
  userId: string,
  launchSnapshot: Pick<SupabaseDirectClient, 'one'>,
  apply: boolean
): Promise<TrophyMilestoneRef[] | null> {
  const start = STARTER_TROPHIES_START_TIME
  if (start === null || !starterTrophiesLaunched())
    throw new Error('Trophies have not launched yet.')
  const launchTime = new Date(start)
  return pg.tx(async (tx) => {
    const user = await tx.oneOrNone(
      `select id from users where id = $1 and created_time < $2 for no key update`,
      [userId, launchTime]
    )
    if (!user) return null
    // Check after acquiring the claim's lock so two workers cannot process
    // the same account, even if both selected it in the same batch.
    const processed = await tx.oneOrNone(
      `select 1 from trophy_starter_backfill where user_id = $1`,
      [userId]
    )
    if (processed) return null

    // A signup can have a pre-launch created_time but commit just after the
    // snapshot. Its empty history should open claims just like any other.
    const stats = await getLaunchTrophyStats(launchSnapshot, userId, launchTime)
    const reached = getClaimableMilestones(stats, [], backfillDefinitions).map(
      ({ definition, milestone }) => ({
        trophy_id: definition.id,
        milestone_id: milestone.id,
      })
    )
    // Push and market views stay private until the owner claims the badge.
    // Record only the zero receipt for those steps.
    const claimed = reached.filter(
      (r) =>
        !backfillDefinitions.some(
          (d) =>
            d.id === r.trophy_id &&
            HIDDEN_STARTER_STAT_KEYS.some((key) => key === d.statKey)
        )
    )
    const params = { userId, reached, claimed }
    if (!apply)
      return tx.manyOrNone<TrophyMilestoneRef>(
        `select trophy_id as "trophyId", milestone_id as "milestoneId"
         from jsonb_to_recordset($[reached:json]) as r(trophy_id text, milestone_id text)
         where not exists (
           select 1 from user_trophy_rewards p
           where p.user_id = $[userId] and p.trophy_id = r.trophy_id and p.milestone_id = r.milestone_id
         )`,
        params
      )

    let recorded: TrophyMilestoneRef[] = []
    if (reached.length) {
      await tx.none(
        `insert into user_trophy_milestones (user_id, trophy_id, milestone_id)
         select $[userId], trophy_id, milestone_id
         from jsonb_to_recordset($[claimed:json]) as r(trophy_id text, milestone_id text)
         on conflict (user_id, trophy_id, milestone_id) do nothing`,
        params
      )
      recorded = await tx.manyOrNone<TrophyMilestoneRef>(
        `insert into user_trophy_rewards (user_id, trophy_id, milestone_id, mana, freezes)
         select $[userId], trophy_id, milestone_id, 0, 0
         from jsonb_to_recordset($[reached:json]) as r(trophy_id text, milestone_id text)
         on conflict (user_id, trophy_id, milestone_id) do nothing
         returning trophy_id as "trophyId", milestone_id as "milestoneId"`,
        params
      )
    }
    await tx.none(`insert into trophy_starter_backfill (user_id) values ($1)`, [
      userId,
    ])
    return recorded
  })
}
