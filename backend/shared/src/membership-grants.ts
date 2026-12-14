import {
  capGrantDuration,
  GrantTransitionMode,
  MembershipGrantMismatchError,
  MembershipGrantResult,
  originalPaidExpiry,
  planGrantTransition,
  paidMembershipTier,
} from 'common/membership-grants'
import {
  broadcastMembershipRenewal,
  MembershipRenewal,
  notifyMembershipRenewal,
  renewDueMembership,
} from './membership-renewal'
import { SupporterTier } from 'common/supporter-config'
import { DAY_MS } from 'common/util/time'
import {
  SupabaseDirectClientTimeout,
  SupabaseTransaction,
} from './supabase/init'
import { getSupporterRows, getUserEntitlements } from './supabase/entitlements'
import { transactWithRetries } from './transact-with-retries'
import { broadcastShopUserState } from './shop-broadcast'
import {
  getMembershipGrantBySource,
  heldGrants,
  readMembershipGrantView,
} from './supabase/membership-grants'
import {
  extendPaidMembership,
  startMembershipGrant,
  writeSupporterRow,
} from './membership-grant-start'
import { canStartMembershipGrant } from './membership-grant-config'
import { log } from './monitoring/log'
import { betsQueue } from './helpers/fn-queue'
import {
  ExpiryNoticeDelivery,
  noticeRecoveryCutoffSql,
  TransitionExpiryNotice,
  publishExpiryNotice,
  writeExtensionNotice,
  writeUpgradeNotice,
  writePastExtensionNotices,
  writeTransitionExpiryNotice,
} from './membership-expiry-notice'

export {
  getActiveMembershipGrant,
  readMembershipGrantView,
} from './supabase/membership-grants'

export async function readDbNowMsExact(tx: SupabaseTransaction) {
  const { now } = await tx.one<{ now: number }>(
    'select (extract(epoch from now()) * 1000)::float8 as now'
  )
  return Number(now)
}

export async function readDbNowMs(tx: SupabaseTransaction) {
  return Math.trunc(await readDbNowMsExact(tx))
}

// PostgreSQL may report a unique violation when concurrent SERIALIZABLE
// transactions both see no row and insert the first entitlement/active grant.
export const grantRetryOptions = {
  isRetryableError: (err: unknown) =>
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    err.code === '23505' &&
    'constraint' in err &&
    (err.constraint === 'membership_grants_one_active' ||
      err.constraint === 'user_entitlements_pkey'),
}

// Called only inside a retried SERIALIZABLE transaction.
export async function advanceGrants(
  tx: SupabaseTransaction,
  userId: string,
  now: number,
  {
    mode = 'advance',
    forMembershipPurchase = false,
    allowRowMismatch = false,
    deferExpiryNotices = false,
    quietStart = false,
  }: {
    mode?: GrantTransitionMode
    forMembershipPurchase?: boolean
    allowRowMismatch?: boolean
    deferExpiryNotices?: boolean
    quietStart?: boolean
  } = {}
) {
  const rows = await getSupporterRows(tx, userId, true)
  const grants = await heldGrants(tx, userId, true)
  const canStart =
    mode === 'advance' &&
    grants.some((g) => g.status === 'banked') &&
    (await canStartMembershipGrant(tx))
  let plan: ReturnType<typeof planGrantTransition>
  try {
    // A stray marker without a live grant carries no paid credit. Checkout
    // can safely replace it, but a conflicting live owner still needs repair.
    const stale =
      mode === 'end-active' &&
      rows.free &&
      !grants.some((g) => g.status === 'active')
    if (stale) {
      await writeSupporterRow(tx, userId, rows.free, null)
      rows.free = null
    }
    plan = planGrantTransition(rows, grants, now, mode, !canStart)
  } catch (error) {
    if (!allowRowMismatch || !(error instanceof MembershipGrantMismatchError))
      throw error
    log.error(error.message, { userId })
    // Non-membership checkout can still price against the current entitlement.
    plan = { ended: null, start: null, restored: null }
  }
  const { ended, start } = plan
  let { restored } = plan
  // A purchase replaces the snapshot. Credit only time left at its stored
  // expiry, without advancing the clock or charging an intervening renewal.
  if (forMembershipPurchase && ended?.pausedPaid && restored) {
    const expiry = originalPaidExpiry(ended.pausedPaid, ended.startedTime!)
    restored = {
      ...restored,
      expiresTime: Date.parse(expiry),
      expiresTimeText: expiry,
    }
  }
  let renewal: MembershipRenewal | null = null
  const notices: ExpiryNoticeDelivery[] = []
  const deferredNotices: TransitionExpiryNotice[] | undefined =
    deferExpiryNotices || quietStart ? [] : undefined
  const unservedMs =
    ended && mode === 'end-active' ? Math.max(0, ended.endsTime! - now) : 0
  if (ended && !unservedMs)
    await tx.one(
      `update membership_grants set status = 'used', ended_time = $2
    where id = $1 and status = 'active' returning id`,
      [ended.id, new Date(now)]
    )
  // End only the grant-owned row. A live paid row keeps its original
  // timestamps and renewal choice. Only legacy grants restore a snapshot.
  if (ended)
    await writeSupporterRow(
      tx,
      userId,
      rows.free,
      ended.pausedPaid ? restored : null
    )
  const extended =
    canStart && restored
      ? await extendPaidMembership(tx, userId, restored, grants, now)
      : null
  if (extended && !quietStart)
    notices.push(await writeExtensionNotice(tx, userId, extended, now, 'new'))

  if (start) {
    const started = await startMembershipGrant(
      tx,
      userId,
      restored,
      start,
      now,
      deferredNotices,
      quietStart
    )
    notices.push(started.notice)
  }
  if (ended?.pausedPaid) {
    const paid = extended ?? restored
    if (
      !forMembershipPurchase &&
      paid?.autoRenew &&
      paid.expiresTime !== undefined &&
      paid.expiresTime <= now
    )
      renewal = await renewDueMembership(
        tx,
        userId,
        paid.entitlementId,
        now,
        mode,
        ended.pausedPaid && !extended
          ? originalPaidExpiry(ended.pausedPaid, ended.startedTime!)
          : undefined,
        deferredNotices
      )
    else if (!forMembershipPurchase && restored && !extended && !start)
      notices.push(
        await writeTransitionExpiryNotice(
          tx,
          userId,
          restored,
          null,
          now,
          deferredNotices
        )
      )
  }
  if (ended && unservedMs > 0)
    await tx.one(
      `update membership_grants set status = 'banked', duration_ms = $2,
        started_time = null, ends_time = null, ended_time = null, paused_paid = null,
        note = concat_ws(' ', note, $3)
        where id = $1 and status = 'active' returning id`,
      [
        ended.id,
        unservedMs,
        `Ended early at ${new Date(
          now
        ).toISOString()}. Re-banked ${unservedMs} ms.`,
      ]
    )
  return {
    started: start?.grant.id ?? renewal?.grant?.id ?? null,
    ended: ended?.id ?? null,
    extended: !!extended,
    entitlements:
      (start || ended || extended) && !renewal?.grant
        ? await getUserEntitlements(tx, userId)
        : null,
    renewal,
    notices,
    deferredNotices,
  }
}

// The owner view settles expired grants on read.
export async function hasDueMembershipGrant(
  tx: SupabaseTransaction,
  userId: string,
  now: number
) {
  const due = await tx.oneOrNone(
    `select 1 from membership_grants where user_id = $1 and status = 'active' and ends_time <= $2`,
    [userId, new Date(now)]
  )
  return !!due
}

type GrantTransitionUpdates = Pick<
  Awaited<ReturnType<typeof advanceGrants>>,
  'entitlements' | 'renewal' | 'notices'
>

export function broadcastGrantTransition(
  userId: string,
  { entitlements, renewal }: GrantTransitionUpdates
) {
  if (entitlements) broadcastShopUserState(userId, { entitlements })
  if (renewal) broadcastMembershipRenewal(renewal)
}

export async function notifyGrantTransition({
  renewal,
  notices,
}: GrantTransitionUpdates) {
  if (renewal) await notifyMembershipRenewal(renewal)
  for (const notice of notices) await publishExpiryNotice(notice)
}

// API entry points call this before taking any queue slot for the user.
export async function runQueuedGrantTransition<T>(
  userId: string,
  commit: () => Promise<{ result: T; change: GrantTransitionUpdates | null }>
) {
  const { result, change } = await betsQueue.enqueueFn(async () => {
    const committed = await commit()
    if (committed.change) broadcastGrantTransition(userId, committed.change)
    return committed
  }, [userId])
  if (change)
    void notifyGrantTransition(change).catch((error) =>
      log.error('Failed to publish membership grant notification', {
        userId,
        error,
      })
    )
  return result
}

export async function processUserMembershipGrants(
  pg: SupabaseDirectClientTimeout,
  userId: string,
  mode: GrantTransitionMode = 'advance',
  onChangeCommitted?: (userId: string) => void
) {
  const change = await betsQueue.enqueueFn(async () => {
    const committed = await transactWithRetries(
      pg,
      5,
      async (tx) => advanceGrants(tx, userId, await readDbNowMs(tx), { mode }),
      grantRetryOptions
    )
    if (committed.started || committed.ended || committed.extended)
      onChangeCommitted?.(userId)
    broadcastGrantTransition(userId, committed)
    return committed
  }, [userId])
  await notifyGrantTransition(change)
  return {
    started: change.started,
    ended: change.ended,
    extended: change.extended,
  }
}

type MembershipGrantInput = {
  userId: string
  tier: SupporterTier
  durationMs: number
  source: string
  sourceId: string
  note?: string
  // Trophy prizes bypass the holding cap.
  uncapped?: boolean
  // Settle trophy parts quietly, then send one notice for the whole account.
  quietStart?: boolean
}

// A quiet trophy batch can both start an upgrade and extend the paid plan.
// The sweep recovers either missing receipt even after prize settlement.
export async function writeCurrentExpiryNotice(
  pg: SupabaseDirectClientTimeout,
  userId: string,
  sweep = false
) {
  const deliveries = await transactWithRetries(
    pg,
    3,
    async (tx) => {
      const { paid, free } = await getSupporterRows(tx, userId, true)
      const now = await readDbNowMs(tx)
      const tier = paidMembershipTier(paid, now)
      const notices: ExpiryNoticeDelivery[] = []
      if (paid && tier) {
        const extension = await writeExtensionNotice(
          tx,
          userId,
          paid,
          now,
          sweep ? 'sweep' : 'batch'
        )
        if (extension) notices.push(extension)
      }
      notices.push(...(await writePastExtensionNotices(tx, userId, now, sweep)))
      const upgrades = await tx.manyOrNone<{ id: string }>(
        `select id from pending_membership_upgrades where user_id = $1
          ${sweep ? `and upgraded_time < ${noticeRecoveryCutoffSql}` : ''}`,
        [userId]
      )
      for (const { id } of upgrades)
        notices.push(await writeUpgradeNotice(tx, userId, id, now))
      if (!sweep && !notices.length && (free || paid)) {
        const row = (free ?? paid)!
        notices.push(
          await writeTransitionExpiryNotice(
            tx,
            userId,
            row,
            row.metadata?.membershipGrantId ?? null,
            now
          )
        )
      }
      return notices
    },
    grantRetryOptions
  )
  for (const delivery of deliveries) await publishExpiryNotice(delivery)
}

// A caller's own condition on a new grant. It is asked inside the grant's
// transaction, after the wait for the user's queue slot and before anything
// is written, so the answer and the grant share one snapshot. false: no grant
// is made and nothing is written. A grant that already exists is returned as
// a duplicate without asking. It can run more than once (retries).
type MembershipGrantPrecondition = (tx: SupabaseTransaction) => Promise<boolean>

export type MembershipGrantRefusal = { grant: null; outcome: 'ineligible' }

// Idempotent per (userId, source, sourceId). Takes the user's betsQueue slot
// so a renewal it settles broadcasts in order with checkouts: never call it
// from inside that user's slot (betsQueue isn't re-entrant; it would deadlock).
export function grantMembershipDays(
  pg: SupabaseDirectClientTimeout,
  input: MembershipGrantInput & { precondition: MembershipGrantPrecondition }
): Promise<MembershipGrantResult | MembershipGrantRefusal>
export function grantMembershipDays(
  pg: SupabaseDirectClientTimeout,
  input: MembershipGrantInput
): Promise<MembershipGrantResult>
export function grantMembershipDays(
  pg: SupabaseDirectClientTimeout,
  input: MembershipGrantInput & { precondition?: MembershipGrantPrecondition }
) {
  return runQueuedGrantTransition<
    MembershipGrantResult | MembershipGrantRefusal
  >(input.userId, () => commitMembershipDays(pg, input))
}

function commitMembershipDays(
  pg: SupabaseDirectClientTimeout,
  input: MembershipGrantInput & { precondition?: MembershipGrantPrecondition }
) {
  const { userId, tier, source, sourceId } = input
  return transactWithRetries(
    pg,
    5,
    async (tx) => {
      const now = await readDbNowMs(tx)
      const lookup = () =>
        getMembershipGrantBySource(tx, userId, source, sourceId)
      const existing = await lookup()
      if (existing)
        return {
          result: {
            grant: existing,
            outcome: 'duplicate' as const,
          },
          change: null,
        }
      if (input.precondition && !(await input.precondition(tx)))
        return {
          result: { grant: null, outcome: 'ineligible' as const },
          change: null,
        }
      const { durationMs, reductionNote } = input.uncapped
        ? { durationMs: input.durationMs, reductionNote: null }
        : capGrantDuration(input.durationMs, await heldGrants(tx, userId), now)
      const note = [input.note, reductionNote].filter(Boolean).join(' ') || null
      if (durationMs === 0) {
        // Nothing left under the cap: keep a used receipt so the source
        // can't grant again, and let the caller (e.g. a trophy claim) succeed.
        await tx.none(
          `insert into membership_grants (user_id,tier,duration_ms,granted_ms,source,source_id,status,note,ended_time)
        values ($1,$2,0,0,$3,$4,'used',$5,$6) on conflict (user_id,source,source_id) do nothing`,
          [userId, tier, source, sourceId, note, new Date(now)]
        )
        const grant = await lookup()
        if (!grant) throw new Error('Membership grant receipt missing')
        return {
          result: { grant, outcome: 'capped' as const },
          change: null,
        }
      }
      const inserted = await tx.oneOrNone(
        `insert into membership_grants (user_id,tier,duration_ms,granted_ms,source,source_id,status,note)
      values ($1,$2,$3,$3,$4,$5,'banked',$6) on conflict (user_id,source,source_id) do nothing returning id`,
        [userId, tier, durationMs, source, sourceId, note]
      )
      const change = inserted
        ? await advanceGrants(tx, userId, now, {
            quietStart: input.quietStart,
          })
        : null
      const grant = await lookup()
      if (!grant) throw new Error('Membership grant receipt missing')
      const outcome: MembershipGrantResult['outcome'] = !inserted
        ? 'duplicate'
        : grant.status === 'applied'
        ? 'applied'
        : grant.status === 'active'
        ? 'started'
        : 'banked'
      const reason =
        outcome === 'banked'
          ? (await readMembershipGrantView(tx, userId, now)).banked.find(
              (g) => g.id === grant.id
            )?.reason
          : undefined
      return {
        result: { grant, outcome, reason },
        change: change && {
          ...change,
          entitlements: change.renewal?.grant
            ? null
            : change.entitlements ?? (await getUserEntitlements(tx, userId)),
        },
      }
    },
    grantRetryOptions
  )
}
