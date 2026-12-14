import {
  getMembershipGrantView,
  MembershipGrant,
  MembershipAddition,
  MembershipGrantView,
} from 'common/membership-grants'
import { SupabaseDirectClient, SupabaseTransaction } from './init'
import { getSupporterRows } from './entitlements'
import { membershipGrantStartsDisabled } from '../membership-grant-config'

type GrantTimestamp =
  | 'startedTime'
  | 'endsTime'
  | 'endedTime'
  | 'appliedTime'
  | 'appliedFrom'
  | 'appliedTo'
type GrantRecord = Omit<MembershipGrant, 'createdTime' | GrantTimestamp> & {
  createdTime: string
} & Record<GrantTimestamp, string | null>

const parseTime = (time: string | null) =>
  time === null ? null : Date.parse(time)

// int8 IDs must survive JSON and pg's lossy global int8 -> number parser.
const grantColumns = `id::text, user_id as "userId", tier, granted_ms as "grantedMs", duration_ms as "durationMs", source, source_id as "sourceId", status,
  created_time as "createdTime", started_time as "startedTime", ends_time as "endsTime",
  applied_time as "appliedTime", applied_ms as "appliedMs", applied_tier as "appliedTier",
  applied_from as "appliedFrom", applied_to as "appliedTo",
  ended_time as "endedTime", paused_paid as "pausedPaid", note`
function convertGrant(g: GrantRecord): MembershipGrant {
  return {
    ...g,
    createdTime: Date.parse(g.createdTime),
    startedTime: parseTime(g.startedTime),
    endsTime: parseTime(g.endsTime),
    endedTime: parseTime(g.endedTime),
    appliedTime: parseTime(g.appliedTime),
    appliedFrom: parseTime(g.appliedFrom),
    appliedTo: parseTime(g.appliedTo),
  }
}

export async function heldGrants(
  pg: SupabaseDirectClient,
  userId: string,
  lock = false
) {
  const rows = await pg.manyOrNone<GrantRecord>(
    `select ${grantColumns} from membership_grants
    where user_id = $1 and status in ('active','banked') order by created_time, membership_grants.id ${
      lock ? 'for update' : ''
    }`,
    [userId]
  )
  return rows.map(convertGrant)
}

export async function getMembershipGrantBySource(
  tx: SupabaseTransaction,
  userId: string,
  source: string,
  sourceId: string
) {
  const row = await tx.oneOrNone<GrantRecord>(
    `select ${grantColumns} from membership_grants
     where user_id = $1 and source = $2 and source_id = $3`,
    [userId, source, sourceId]
  )
  return row && convertGrant(row)
}

export async function getActiveMembershipGrant(
  pg: SupabaseDirectClient,
  userId: string
) {
  const row = await pg.oneOrNone<GrantRecord>(
    `select ${grantColumns} from membership_grants where user_id = $1 and status = 'active'`,
    [userId]
  )
  return row && convertGrant(row)
}

export async function readMembershipGrantView(
  tx: SupabaseTransaction,
  userId: string,
  now: number
) {
  const grants = await heldGrants(tx, userId)
  const rows = await getSupporterRows(tx, userId)
  return getMembershipGrantView(
    rows,
    grants,
    now,
    await membershipGrantStartsDisabled(tx)
  )
}

// Only the owner endpoint needs history. Sum the remaining portions before
// limiting the list, excluding older rows replaced by a tier change.
export async function readOwnerGrantView(
  tx: SupabaseTransaction,
  userId: string,
  now: number
): Promise<MembershipGrantView> {
  const view = await readMembershipGrantView(tx, userId, now)
  const pending = await tx.oneOrNone(
    `select 1 from user_trophy_rewards r
     where r.user_id = $1 and r.membership_status = 'pending'
       and not exists (select 1 from membership_grants g where g.user_id = r.user_id
         and g.source = 'trophy' and g.source_id = r.trophy_id || '/' || r.milestone_id)
     limit 1`,
    [userId]
  )
  const additions = await tx.manyOrNone<
    MembershipAddition & { remaining: number }
  >(
    `select g.id::text, g.tier, g.applied_tier as "appliedTier", g.applied_ms as "appliedMs",
       floor(extract(epoch from g.applied_time) * 1000)::bigint as "appliedTime",
       coalesce(sum(greatest(0, extract(epoch from
         (g.applied_to - greatest(g.applied_from, $2::timestamptz))) * 1000))
         filter (where e.user_id is not null) over (), 0)::bigint as remaining
     from membership_grants g
     left join user_entitlements e on e.user_id = g.user_id
       and e.entitlement_id = 'supporter-' || g.applied_tier
       and e.metadata->>'membershipGrantId' is null
       and e.granted_time <= g.applied_time and e.expires_time >= g.applied_to
     where g.user_id = $1 and g.status = 'applied'
     order by g.applied_time desc, g.applied_to desc limit 10`,
    [userId, new Date(now)]
  )
  return {
    ...view,
    hasPendingRewards: !!pending,
    recentAdditions: additions.map(
      ({ remaining: _remaining, ...addition }) => addition
    ),
    remainingFreeMs: additions[0]?.remaining ?? 0,
  }
}
