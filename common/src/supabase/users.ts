import { removeUndefinedProps } from 'common/util/object'
import { Row, run, SupabaseClient, tsToMillis } from './utils'
import { PrivateUser, User } from 'common/user'
import { toPublicUser } from 'common/user-admin-notes'

export async function getUserForStaticProps(
  db: SupabaseClient,
  username: string
) {
  const { data } = await run(db.from('users').select().eq('username', username))
  return convertUser(data[0] ?? null)
}

export async function getUserByIdForStaticProps(
  db: SupabaseClient,
  userId: string
) {
  const { data } = await run(db.from('users').select().eq('id', userId))
  return convertUser(data[0] ?? null)
}

// assumes logged in
export async function getUserAndPrivateUserForStaticProps(
  db: SupabaseClient,
  userId: string
) {
  const [user, privateUser] = await Promise.all([
    run(db.from('users').select().eq('id', userId)),
    run(db.from('private_users').select().eq('id', userId)),
  ])
  return {
    user: convertUser(user.data[0]),
    privateUser: convertPrivateUser(privateUser.data[0]),
  }
}

// Every user object built from a users row goes through toPublicUser: the row
// is world-readable and this object is sent to browsers (page props, API
// responses, websocket payloads), so admin-only keys are dropped at the source.
export function convertUser(row: Row<'users'>): User
export function convertUser(row: Row<'users'> | null): User | null {
  if (!row) return null

  return removeUndefinedProps({
    avatarUrl: 'avatarUrl' in row ? row.avatarUrl : undefined,
    isBannedFromPosting:
      'isBannedFromPosting' in row ? row.isBannedFromPosting : undefined,
    ...toPublicUser((row.data ?? {}) as Record<string, unknown>),
    createdTime: tsToMillis(row.created_time),
    id: row.id,
    username: row.username,
    name: row.name,
    balance: row.balance,
    cashBalance: row.cash_balance,
    spiceBalance: row.spice_balance,
    totalDeposits: row.total_deposits,
    totalCashDeposits: row.total_cash_deposits,
    isBot:
      'is_bot' in row
        ? (row as any).is_bot
        : 'isBot' in row
        ? (row as any).isBot
        : undefined,
  } as User)
}

export function convertPrivateUser(row: Row<'private_users'>): PrivateUser
export function convertPrivateUser(
  row: Row<'private_users'> | null
): PrivateUser | null {
  if (!row) return null
  return row.data as PrivateUser
}

export const displayUserColumns = `id,name,username,is_bot as "isBot",data->>'avatarUrl' as "avatarUrl",data->'isBannedFromPosting' as "isBannedFromPosting"`
export const prefixedDisplayUserColumns = displayUserColumns
  .split(',')
  .map((col) => `u.${col}`)
  .join(',')
