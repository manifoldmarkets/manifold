import { RESERVED_PATHS } from 'common/envs/constants'
import { DEV_CONFIG } from 'common/envs/dev'
import { PROD_CONFIG } from 'common/envs/prod'
import { PrivateUser } from 'common/user'
import { getDefaultNotificationPreferences } from 'common/user-notification-preferences'
import { cleanDisplayName, cleanUsername } from 'common/util/clean-username'
import { randomString } from 'common/util/random'
import * as admin from 'firebase-admin'
import { getStorage } from 'firebase-admin/storage'
import { matches } from 'lodash'
import { track } from 'shared/analytics'
import { trackSignupFB } from 'shared/fb-analytics'
import {
  getAverageContractEmbedding,
  getAverageGroupEmbedding,
  getDefaultEmbedding,
  normalizeAndAverageVectors,
} from 'shared/helpers/embeddings'
import { generateAvatarUrl } from 'shared/helpers/generate-and-update-avatar-urls'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import {
  getUser,
  getUserAndPrivateUserOrThrow,
  getUserByUsername,
  isProd,
  log,
} from 'shared/utils'

import { ValidatedAPIParams } from 'common/api/schema'
import { APIError } from 'common/api/utils'
import { SIGNUP_BONUS_DESCRIPTION, getStartingBalance } from 'common/economy'
import { onCreateUser } from 'shared/helpers/on-create-user'
import { insert } from 'shared/supabase/utils'
import { runTxnFromBank } from 'shared/txn/run-txn'

const isUserConflict = matches({ code: '23505', table: 'users' })

export const createUserMain = async (
  props: ValidatedAPIParams<'createuser'>,
  userId: string,
  ip: string,
  host: string | undefined
) => {
  const { deviceToken: preDeviceToken, adminToken, visitedContractIds } = props
  const firebaseUser = await admin.auth().getUser(userId)

  const testUserAKAEmailPasswordUser =
    firebaseUser.providerData[0].providerId === 'password'
  if (
    testUserAKAEmailPasswordUser &&
    adminToken !== process.env.TEST_CREATE_USER_KEY
  ) {
    throw new APIError(
      401,
      'Must use correct TEST_CREATE_USER_KEY to create user with email/password'
    )
  }

  log(`Create user from: ${host}`)

  const deviceToken = testUserAKAEmailPasswordUser
    ? randomString() + randomString()
    : preDeviceToken

  const fbUser = await admin.auth().getUser(userId)
  const email = fbUser.email
  const emailName = email?.replace(/@.*$/, '')

  if (email?.includes('ccvem')) {
    throw new APIError(403, 'Create user disabled temporarily')
  }

  const rawName = fbUser.displayName || emailName || 'User' + randomString(4)
  const name = cleanDisplayName(rawName)

  const pg = createSupabaseDirectClient()

  const isBlocked = await pg.oneOrNone<{ id: number }>(
    `select id from signup_blocklist
     where (entry_type = 'ip' and value = $1)
        or (entry_type = 'device_token' and value = $2)
     limit 1`,
    [ip, deviceToken]
  )
  if (isBlocked) {
    throw new APIError(403, 'Account creation is not available')
  }

  const userAlreadyExists = () =>
    new APIError(403, 'User already exists', { userId })
  if (await getUser(userId, pg)) throw userAlreadyExists()

  // Two signups can pass the check together. Give each upload its own name
  // so the losing request can't replace the winner's avatar.
  const avatarUrl =
    fbUser.photoURL ||
    (await generateAvatarUrl(userId, name, getStorageBucket(), true))

  let username = cleanUsername(name)

  // Check username case-insensitive
  const dupes = await pg.one<number>(
    `select count(*) from users where username ilike $1`,
    [username],
    (r) => r.count
  )
  const usernameExists = dupes > 0
  const isReservedName = RESERVED_PATHS.includes(username)
  if (usernameExists || isReservedName) username += randomString(4)

  const { user, privateUser } = await pg.tx(async (tx) => {
    if (await getUser(userId, tx)) throw userAlreadyExists()

    // Check exact username to avoid problems with duplicate requests
    const sameNameUser = await getUserByUsername(username, tx)
    if (sameNameUser)
      throw new APIError(403, 'Username already taken', { username })

    // users.created_time defaults to now(), which is stable for the transaction.
    // Use the same instant even if signup spans the starter trophy cutover.
    const { signupTime } = await tx.one<{ signupTime: number }>(
      'select floor(extract(epoch from now()) * 1000)::float8 as "signupTime"'
    )
    const grant = getStartingBalance(signupTime)
    const userData = {
      id: userId,
      avatarUrl,
      streakForgiveness: 0,
      shouldShowWelcome: true,
      creatorTraders: { daily: 0, weekly: 0, monthly: 0, allTime: 0 },
      // Paid in full below, so identity verification never pays a top-up.
      signupBonusPaid: grant,
    }

    const privateUser: PrivateUser = {
      id: userId,
      email,
      initialIpAddress: ip,
      initialDeviceToken: deviceToken,
      notificationPreferences: getDefaultNotificationPreferences(),
      blockedUserIds: [],
      blockedByUserIds: [],
      blockedContractIds: [],
      blockedGroupSlugs: [],
    }

    await insert(tx, 'users', {
      id: userId,
      name: name,
      username: username,
      data: userData,
    }).catch((error: unknown) => {
      // Another tab can commit between the existence check and this insert.
      if (isUserConflict(error)) throw userAlreadyExists()
      throw error
    })

    // The full signup bonus is paid up front; identity verification is
    // optional and pays nothing extra.
    await runTxnFromBank(tx, {
      fromType: 'BANK',
      toId: userId,
      toType: 'USER',
      amount: grant,
      token: 'M$',
      category: 'SIGNUP_BONUS',
      description: SIGNUP_BONUS_DESCRIPTION,
    })

    await insert(tx, 'private_users', {
      id: privateUser.id,
      data: privateUser,
    })

    // The insert predates the credit to balance and total deposits.
    return getUserAndPrivateUserOrThrow(userId, tx)
  })

  log('created user ', { username: user.username, firebaseId: userId })

  const continuation = async () => {
    const pg = createSupabaseDirectClient()
    await track(user.id, 'create user', { username: user.username }, { ip })

    await addContractsToSeenMarketsTable(userId, visitedContractIds, pg)
    await upsertNewUserEmbeddings(userId, visitedContractIds, pg)

    if (process.env.FB_ACCESS_TOKEN)
      await trackSignupFB(
        process.env.FB_ACCESS_TOKEN,
        user.id,
        email ?? '',
        ip
      ).catch((e) => log('error fb tracking:', e))
    else log('no FB_ACCESS_TOKEN')
    await onCreateUser(user, privateUser)
  }

  return {
    result: {
      user,
      privateUser,
    },
    continue: continuation,
  }
}

async function addContractsToSeenMarketsTable(
  userId: string,
  visitedContractIds: string[] | undefined,
  pg: SupabaseDirectClient
) {
  if (!visitedContractIds || visitedContractIds.length === 0) return

  await pg.none(
    `insert into user_contract_views (user_id, contract_id, page_views, last_page_view_ts)
     select $1, unnest($2::text[]), 1, now()
     on conflict (user_id, contract_id) do nothing`,
    [userId, visitedContractIds]
  )
}

async function upsertNewUserEmbeddings(
  userId: string,
  visitedContractIds: string[] | undefined,
  pg: SupabaseDirectClient
): Promise<void> {
  log('Averaging contract embeddings for user ' + userId, {
    visitedContractIds,
  })
  let embed = await getAverageContractEmbedding(pg, visitedContractIds)
  if (!embed) embed = await getDefaultEmbedding(pg)
  const groupIds =
    visitedContractIds && visitedContractIds.length > 0
      ? await pg.map(
          `select group_id
        from group_contracts
        where contract_id = any($1)`,
          [visitedContractIds],
          (r) => r.group_id
        )
      : []
  log('Averaging group embeddings for user ' + userId, { groupIds })
  const groupEmbed = await getAverageGroupEmbedding(pg, groupIds)
  if (groupEmbed) {
    embed = normalizeAndAverageVectors([embed, embed, groupEmbed])
  }

  await pg.none(
    `insert into user_embeddings (user_id, interest_embedding, contract_view_embedding)
            values ($1, $2, $2)
            on conflict (user_id)
            do update set
            interest_embedding = $2,
            contract_view_embedding = $2
            `,
    [userId, embed]
  )
}

export function getStorageBucket() {
  const id = isProd()
    ? PROD_CONFIG.firebaseConfig.storageBucket
    : DEV_CONFIG.firebaseConfig.storageBucket
  return getStorage().bucket(id)
}
