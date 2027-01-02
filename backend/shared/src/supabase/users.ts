import { pgp, SupabaseDirectClient } from 'shared/supabase/init'
import { WEEK_MS } from 'common/util/time'
import { APIError } from 'common/api/utils'
import { PrivateUser, User } from 'common/user'
import { FieldValFunction, updateData } from './utils'
import {
  broadcastUpdatedPrivateUser,
  broadcastUpdatedUser,
} from 'shared/websockets/helpers'
import { removeUndefinedProps } from 'common/util/object'
import { getBettingStreakResetTimeBeforeNow } from 'shared/utils'
import { log } from 'node:console'
import { groupBy, mapValues, omitBy, sumBy } from 'lodash'
import { Row } from 'common/supabase/utils'

// used for API to allow username as parm
export const getUserIdFromUsername = async (
  pg: SupabaseDirectClient,
  username?: string
) => {
  if (!username) return undefined
  const id = await pg.oneOrNone(
    `select id from users where username = $1`,
    [username],
    (r) => r?.id as string
  )
  if (!id) throw new APIError(400, 'No user found with that username')
  return id
}

export const getUserFollowerIds = async (
  userId: string,
  pg: SupabaseDirectClient
) => {
  const userFollowerIds = await pg.manyOrNone<{ user_id: string }>(
    `select user_id from user_follows where follow_id = $1`,
    [userId]
  )
  return userFollowerIds.map((r) => r.user_id)
}
export const getAllUserIds = async (pg: SupabaseDirectClient) => {
  const userIds = await pg.map(`select id from users`, [], (r) => r.id)
  return userIds
}

export const getWhenToIgnoreUsersTime = () => {
  // Always get the same time a month ago today so postgres can cache the query
  const today = new Date()
  today.setUTCHours(0, 0, 0, 0)
  return today.getTime() - 2 * WEEK_MS
}

export const getMostlyActiveUserIds = async (
  pg: SupabaseDirectClient,
  randomNumberThreshold?: number,
  userIds?: string[]
) => {
  const longAgo = getWhenToIgnoreUsersTime()
  return await pg.map(
    `select id
            from users
            join (
             select ucv.user_id, max(
               greatest(ucv.last_page_view_ts, ucv.last_promoted_view_ts, ucv.last_card_view_ts)
             ) as max_created_time
             from user_contract_views ucv
             group by ucv.user_id
         ) as ucv on id = ucv.user_id
     where (
         ((data->'lastBetTime')::bigint is not null and (data->'lastBetTime')::bigint >= $1) or
         ((data->'lastBetTime')::bigint is null and users.created_time >= $2) or
         (ucv.max_created_time >= $2) or
         ($3 is null or (random() <=  $3))
         )
        and ($4 is null or id = any($4))
       `,
    [longAgo, new Date(longAgo).toISOString(), randomNumberThreshold, userIds],
    (r: { id: string }) => r.id
  )
}

// What updateUser accepts. name, username and isBot are columns and take plain
// values. Every other field lives in the data JSONB and may also be given a
// FieldVal (FieldVal.delete() to remove the key, and so on).
type UserColumnField = 'name' | 'username' | 'isBot'
export type UserFieldsUpdate = Partial<Pick<User, UserColumnField>> & {
  [K in Exclude<keyof User, UserColumnField>]?: User[K] | FieldValFunction
}

/** Updates user data. Handles name/username as top-level columns automatically.
 *  Do not use for balances — use incrementBalance instead.
 *
 *  Returns what it announces on the user's websocket topic: the new values,
 *  without the fields that were given a FieldVal (an instruction to the
 *  database is not a value). Pass broadcast: false inside a transaction and
 *  send the returned update with broadcastUpdatedUser once it has committed:
 *  otherwise a transaction that rolls back has announced a change that never
 *  happened. */
export const updateUser = async (
  db: SupabaseDirectClient,
  id: string,
  update: UserFieldsUpdate,
  // Pass false inside a transaction and broadcast after it commits.
  options?: { broadcast?: boolean }
): Promise<Partial<User> & { id: string }> => {
  const { name, username, isBot, ...rest } = update

  // name, username, and is_bot are top-level columns, not in the data JSONB.
  // Set them directly so they don't silently land in the wrong place.
  if (name !== undefined || username !== undefined || isBot !== undefined) {
    const setClauses: string[] = []
    const values: any[] = []
    let idx = 1
    if (name !== undefined) {
      setClauses.push(`name = $${idx++}`)
      values.push(name)
    }
    if (username !== undefined) {
      setClauses.push(`username = $${idx++}`)
      values.push(username)
    }
    if (isBot !== undefined) {
      setClauses.push(`is_bot = $${idx++}`)
      values.push(isBot)
    }
    values.push(id)
    await db.none(
      `update users set ${setClauses.join(', ')} where id = $${idx}`,
      values
    )
  }

  // Update the data JSONB column with everything else
  if (Object.keys(rest).length > 0) {
    await updateData(db, 'users', 'id', { id, ...rest })
  }

  const userUpdate = {
    id,
    ...omitBy(update, (value) => typeof value === 'function'),
  } as Partial<User> & { id: string }
  if (options?.broadcast !== false) broadcastUpdatedUser(userUpdate)
  return userUpdate
}

// Record a completed mana purchase on the user row: mark them a purchaser and,
// if they have no bonusEligibility yet, promote them to 'eligible' (bonuses
// without prizes). Monotonic — only promotes from an unset state, so it never
// overrides 'verified'/'grandfathered'/'ineligible'/'requires_verification' and
// never downgrades anyone. Deliberately leaves prizeEligibility untouched (a
// purchase never unlocks cash raffles) and never pays the signup/referral lump
// sum (that stays on the KYC path). Shared by the Stripe and Daimo purchase
// webhooks so the promotion rule has a single source of truth.
export const recordManaPurchase = async (
  tx: SupabaseDirectClient,
  userId: string,
  // Pass false inside a transaction and broadcast after it commits.
  options?: { broadcast?: boolean }
) => {
  const row = await tx.oneOrNone<{ bonusEligibility: string | null }>(
    `select data->>'bonusEligibility' as "bonusEligibility"
       from users where id = $1`,
    [userId]
  )
  return await updateUser(
    tx,
    userId,
    {
      purchasedMana: true,
      ...(row?.bonusEligibility
        ? {}
        : { bonusEligibility: 'eligible' as const }),
    },
    options
  )
}

// private_users has 2 columns that aren't in the data column
export type UpdateType =
  | Partial<PrivateUser>
  | {
      [key in keyof PrivateUser]?: FieldValFunction
    }

export const updatePrivateUser = async (
  db: SupabaseDirectClient,
  id: string,
  update: UpdateType,
  opts: { broadcast?: boolean } = {}
) => {
  await updateData(db, 'private_users', 'id', { id, ...update })
  if (opts.broadcast !== false) broadcastUpdatedPrivateUser(id)
}

export const incrementBalance = async (
  db: SupabaseDirectClient,
  id: string,
  deltas: {
    balance?: number
    cashBalance?: number
    spiceBalance?: number
    totalDeposits?: number
    totalCashDeposits?: number
  },
  options?: {
    // Pass false inside a transaction that may be retried, and broadcast the
    // returned user update once it has committed (see AnswerWriteOptions in
    // ./answers.ts): an attempt that rolls back after the write would
    // otherwise announce a balance that never existed.
    broadcast?: boolean
  }
): Promise<(Partial<User> & { id: string }) | undefined> => {
  const supplied = [
    ['balance', deltas.balance],
    ['cash_balance', deltas.cashBalance],
    ['spice_balance', deltas.spiceBalance],
    ['total_deposits', deltas.totalDeposits],
    ['total_cash_deposits', deltas.totalCashDeposits],
  ].filter(([_, v]) => v !== undefined)

  // Check every delta that was passed before dropping the zeros. NaN is falsy,
  // so dropping first would skip a NaN balance change and still apply the
  // other deltas. Interpolating Infinity used to fail the query; keep failing
  // rather than writing a non-finite balance.
  for (const [k, v] of supplied) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(`incrementBalance: ${k} delta must be finite, got ${v}`)
    }
  }
  const updates = supplied.filter(([_, v]) => v !== 0)

  if (updates.length === 0) {
    return undefined
  }

  const result = await db.one(
    `update users set $2:raw where id = $1 returning id, $3:name`,
    [
      id,
      updates
        .map(([k, v]) => pgp.as.format('$1:alias = $1:alias + $2', [k, v]))
        .join(','),
      updates.map(([k]) => k),
    ]
  )

  const userUpdate = removeUndefinedProps({
    id,
    balance: result.balance,
    cashBalance: result.cash_balance,
    spiceBalance: result.spice_balance,
    totalDeposits: result.total_deposits,
    totalCashDeposits: result.total_cash_deposits,
  })
  if (options?.broadcast !== false) broadcastUpdatedUser(userUpdate)
  return userUpdate
}

export const incrementStreakQuery = (user: User, newBetTime: number) => {
  const betStreakResetTime = getBettingStreakResetTimeBeforeNow()

  return pgp.as.format(
    `
    WITH old_data AS (
      SELECT 
        coalesce((data->>'lastBetTime')::bigint, 0) AS lastBetTime,
        coalesce((data->>'currentBettingStreak')::int, 0) AS currentBettingStreak
      FROM users
      WHERE id = $1
    )
    UPDATE users SET 
      data = jsonb_set(
        jsonb_set(data, '{currentBettingStreak}', 
          CASE
            WHEN old_data.lastBetTime < $2
            THEN (old_data.currentBettingStreak + 1)::text::jsonb
            ELSE old_data.currentBettingStreak::text::jsonb
          END
        ),
        '{lastBetTime}', to_jsonb($3)::jsonb
      )
    FROM old_data
    WHERE users.id = $1
    RETURNING 
      CASE
        WHEN old_data.lastBetTime < $2 THEN true
        ELSE false
      END AS streak_incremented
  `,
    [user.id, betStreakResetTime, newBetTime]
  )
}

export const bulkIncrementBalances = async (
  db: SupabaseDirectClient,
  userUpdates: {
    id: string
    balance?: number
    cashBalance?: number
    spiceBalance?: number
    totalDeposits?: number
    totalCashDeposits?: number
  }[]
) => {
  if (userUpdates.length === 0) return
  const query = bulkIncrementBalancesQuery(userUpdates)
  const results = await db.many(query)
  broadcastUserUpdates(results)
}

export type UserUpdate = Pick<
  Row<'users'>,
  | 'id'
  | 'balance'
  | 'cash_balance'
  | 'spice_balance'
  | 'total_deposits'
  | 'total_cash_deposits'
>
export const broadcastUserUpdates = (userUpdates: UserUpdate[]) => {
  for (const row of userUpdates) {
    broadcastUpdatedUser({
      id: row.id,
      balance: row.balance,
      cashBalance: row.cash_balance,
      spiceBalance: row.spice_balance,
      totalDeposits: row.total_deposits,
      totalCashDeposits: row.total_cash_deposits,
    })
  }
}

type BalanceDeltas = {
  id: string
  balance?: number
  cashBalance?: number
  spiceBalance?: number
  totalDeposits?: number
  totalCashDeposits?: number
}
const BALANCE_DELTA_FIELDS = [
  'balance',
  'cashBalance',
  'spiceBalance',
  'totalDeposits',
  'totalCashDeposits',
] as const

// pg-promise writes NaN and ±Infinity as the quoted text 'NaN' and
// '+Infinity'. In the VALUES list below Postgres reads that as a numeric
// whenever another row has a number with decimals in the same column, and the
// user's balance becomes NaN: it stays NaN through every later increment, and
// a NaN balance passes any "has enough" comparison. (Beside whole numbers, or
// alone, the statement happens to fail instead.) So a delta that is not a
// finite number throws here, before any SQL exists, and the caller's
// transaction rolls back.
const assertFiniteBalanceDeltas = (update: BalanceDeltas) => {
  for (const field of BALANCE_DELTA_FIELDS) {
    const delta: unknown = update[field]
    // Left out: no change to that column.
    if (delta === undefined) continue
    if (typeof delta !== 'number' || !Number.isFinite(delta)) {
      throw new Error(
        `bulkIncrementBalancesQuery: ${field} delta for user ${update.id} must be a finite number, got ${delta}`
      )
    }
  }
}

export const bulkIncrementBalancesQuery = (userUpdates: BalanceDeltas[]) => {
  if (userUpdates.length === 0) return 'select 1 where false'

  // Each row on its own, before they are added up: adding hides a null
  // (counted as zero) and joins a string to its neighbour.
  userUpdates.forEach(assertFiniteBalanceDeltas)

  // Group and sum updates for duplicate user IDs
  const groupedUpdates = groupBy(userUpdates, 'id')
  const summedUpdates = mapValues(groupedUpdates, (updates) => ({
    id: updates[0].id,
    balance: sumBy(updates, 'balance') ?? 0,
    cashBalance: sumBy(updates, 'cashBalance') ?? 0,
    spiceBalance: sumBy(updates, 'spiceBalance') ?? 0,
    totalDeposits: sumBy(updates, 'totalDeposits') ?? 0,
    totalCashDeposits: sumBy(updates, 'totalCashDeposits') ?? 0,
  }))
  // And the totals: finite deltas can still add up past the largest number.
  Object.values(summedUpdates).forEach(assertFiniteBalanceDeltas)

  const values = Object.values(summedUpdates)
    .map((update) =>
      pgp.as.format(`($1, $2, $3, $4, $5, $6)`, [
        update.id,
        update.balance,
        update.cashBalance,
        update.spiceBalance,
        update.totalDeposits,
        update.totalCashDeposits,
      ])
    )
    .join(',\n')

  return `update users as u
    set
        balance = u.balance + v.balance,
        cash_balance = u.cash_balance + v.cash_balance,
        spice_balance = u.spice_balance + v.spice_balance,
        total_deposits = u.total_deposits + v.total_deposits,
        total_cash_deposits = u.total_cash_deposits + v.total_cash_deposits
    from (values ${values}) as v(id, balance, cash_balance, spice_balance, total_deposits, total_cash_deposits)
    where u.id = v.id
    returning u.id, u.balance, u.cash_balance, u.spice_balance, u.total_deposits, u.total_cash_deposits
    `
}

export const getUserIdFromReferralCode = async (
  pg: SupabaseDirectClient,
  referralCode: string | undefined
) => {
  if (!referralCode) return undefined
  const startOfId = referralCode.replace(/#/g, '0')
  log('startOfId', startOfId)
  return await pg.oneOrNone(
    `select id, coalesce((data->>'sweepstakesVerified')::boolean, false) as sweeps_verified from users
           where id ilike $1 || '%' limit 1`,
    [startOfId],
    (r) =>
      r
        ? {
            id: r.id as string,
            sweepsVerified: r.sweeps_verified as boolean,
          }
        : null
  )
}
export const getReferrerInfo = async (
  pg: SupabaseDirectClient,
  referredByUserId: string | undefined
) => {
  if (!referredByUserId) return undefined
  return await pg.oneOrNone(
    `select id,
       coalesce((data->>'sweepstakesVerified')::boolean, false) as sweeps_verified
       from users where id = $1 
      `,
    [referredByUserId],
    (row) =>
      row
        ? {
            id: row.id as string,
            sweepsVerified: row.sweeps_verified as boolean,
          }
        : null
  )
}
