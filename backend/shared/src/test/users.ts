import { log } from 'shared/monitoring/log'
import { incrementBalance, updateUser } from 'shared/supabase/users'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { randomString } from 'common/util/random'
import * as admin from 'firebase-admin'
import { createUserMain } from 'shared/create-user-main'
import { createApiKey } from 'shared/api-keys'

export const getTestUsers = async (pg: SupabaseDirectClient, limit: number) => {
  const totalPrivateUsers = await pg.one(
    `select count(*) from private_users where data->>'email' ilike '%manifoldtestnewuser%'`
  )
  const missing = limit - totalPrivateUsers.count
  if (missing > 0) {
    log('No enough new users, will create ' + missing + ' more')
  }
  const auth = admin.app().auth()
  const missingUserIds = await Promise.all(
    Array.from({ length: missing }).map(async () => {
      const userCredential = await auth.createUser({
        email: 'manifoldTestNewUser+' + randomString() + '@gmail.com',
        password: randomString(16),
        emailVerified: true,
        displayName: 'Manifold Test User',
      })
      log('success creating firebase user', userCredential.uid)
      await createUserMain(
        {
          adminToken: process.env.TEST_CREATE_USER_KEY,
        },
        userCredential.uid,
        '0.0.0.0',
        'localhost'
      )
      return userCredential.uid
    })
  )

  log(`created ${missingUserIds.length} test users`)

  const testUserIds = await pg.map(
    `select pu.id from private_users pu
              join users u on pu.id = u.id
              where pu.data->>'email' ilike '%manifoldtestnewuser%'
              and not coalesce((u.data->'isBannedFromPosting')::boolean,false)
              order by random()
              limit $1`,
    [limit],
    (r) => r.id as string
  )
  log('got private users')
  await Promise.all(
    testUserIds.map(async (id) => {
      await incrementBalance(pg, id, {
        balance: 10_000,
        cashBalance: 1_000,
        totalCashDeposits: 1_000,
        totalDeposits: 10_000,
      })
      await updateUser(pg, id, {
        sweepstakesVerified: true,
        idVerified: true,
        sweepstakes5kLimit: false,
        kycDocumentStatus: 'verified',
        kycLastAttemptTime: Date.now(),
      })
    })
  )
  log(`${testUserIds.length} user balances incremented by 10k`)
  // Keys are stored only as hashes, so an existing key can't be read back:
  // give each test user a fresh one.
  const privateUsers = await Promise.all(
    testUserIds.map(async (id) => {
      const apiKey = await createApiKey(pg, id, 'personal', { replace: true })
      if (!apiKey) throw new Error(`Couldn't make an API key for ${id}`)
      return { id, apiKey }
    })
  )
  log('generated api keys for users')
  return privateUsers
}
