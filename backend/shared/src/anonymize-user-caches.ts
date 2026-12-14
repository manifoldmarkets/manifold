import { contractPath } from 'common/contract'
import { removeUndefinedProps } from 'common/util/object'
import { RANDOM_STRING_ALPHABET } from 'common/util/random'
import { chunk, uniqBy } from 'lodash'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { log, revalidateContractStaticProps } from 'shared/utils'

export type UserIdentity = { name: string; username: string; avatarUrl: string }
type ContractPage = { slug: string; creatorUsername: string }

// The randomString alphabet is alphanumeric, so no character class escaping is needed.
const deletedUsername = new RegExp(`^deleted_[${RANDOM_STRING_ALPHABET}]{8}$`)
const deletedName = new RegExp(`^Deleted User [${RANDOM_STRING_ALPHABET}]{4}$`)

export const isAnonymizedIdentity = (username: string, name: string) =>
  deletedUsername.test(username) && deletedName.test(name)

export const getUserIdentityFields = (update: Partial<UserIdentity>) => ({
  creator: removeUndefinedProps({
    creatorName: update.name,
    creatorUsername: update.username,
    creatorAvatarUrl: update.avatarUrl,
  }),
  user: removeUndefinedProps({
    userName: update.name,
    userUsername: update.username,
    userAvatarUrl: update.avatarUrl,
  }),
})

// Profile edits can change just one field. Leave omitted fields untouched.
export const updateUserDenormalizedFields = async (
  pg: SupabaseDirectClient,
  userId: string,
  update: Partial<UserIdentity>
) => {
  log('Updating denormalized user data on contracts...')
  const { creator, user } = getUserIdentityFields(update)
  const { rowCount: contracts } = await pg.result(
    `update contracts set data = data || $2:json where creator_id = $1`,
    [userId, creator]
  )
  log(`Updated ${contracts} contracts.`)

  const { rowCount: contract_comments } = await pg.result(
    `update contract_comments set data = data || $2:json where user_id = $1`,
    [userId, user]
  )
  log(`Updated ${contract_comments} comments.`)

  const { rowCount: old_posts } = await pg.result(
    `update old_posts set data = data || $2:json where creator_id = $1`,
    [userId, creator]
  )
  log(`Updated ${old_posts} posts.`)
  log('Done denormalizing!')
  return { contracts, contract_comments, old_posts }
}

export const scrubUserIdentityCaches = (
  pg: SupabaseDirectClient,
  userId: string,
  identity: UserIdentity,
  opts: { clearEmail: boolean; previousUsername?: string }
) =>
  pg.tx(async (tx) => {
    // Capture each market's stored creator username before the rename
    // overwrites it. After an earlier anonymize that skipped the caches, the
    // stored one is the real old username and the caller's previous username
    // is only the earlier random one, so refresh both paths.
    const created = await tx.manyOrNone<{
      slug: string
      creatorUsername: string | null
    }>(
      `select slug, data->>'creatorUsername' as "creatorUsername"
       from contracts where creator_id = $1 and slug is not null`,
      [userId]
    )
    const renamed = await updateUserDenormalizedFields(tx, userId, identity)

    // Newer bets and metrics have no identity cache. Don't add one or fire
    // update triggers for those rows.
    const { user: fields } = getUserIdentityFields(identity)
    const updateLegacy = async (
      table: 'contract_bets' | 'user_contract_metrics'
    ) => {
      const { rowCount } = await tx.result(
        `update $1:name set data = data || $2:json
         where user_id = $3 and data ?| $4::text[]`,
        [table, fields, userId, Object.keys(fields)]
      )
      return rowCount
    }
    const contract_bets = await updateLegacy('contract_bets')
    const user_contract_metrics = await updateLegacy('user_contract_metrics')

    const values = [
      userId,
      identity.name,
      identity.username,
      identity.avatarUrl,
    ]
    const { rowCount: chart_annotations } = await tx.result(
      `update chart_annotations
       set creator_name = $2, creator_username = $3, creator_avatar_url = $4
       where creator_id = $1`,
      values
    )
    const { rowCount: dashboards } = await tx.result(
      `update dashboards
       set creator_name = $2, creator_username = $3, creator_avatar_url = $4
       where creator_id = $1`,
      values
    )
    const { rowCount: posts } = await tx.result(
      `update posts set user_name = $2, user_username = $3, user_avatar_url = $4
       where user_id = $1`,
      values
    )

    let private_users = 0
    if (opts.clearEmail) {
      const result = await tx.result(
        `update private_users set data = data - 'email' - 'old_e_mail'
         where id = $1 and data ?| array['email', 'old_e_mail']`,
        [userId]
      )
      private_users = result.rowCount
    }

    const commented = await tx.manyOrNone<ContractPage>(
      `select slug, data->>'creatorUsername' as "creatorUsername"
       from contracts
       where id in (select contract_id from contract_comments where user_id = $1)
         and slug is not null and data->>'creatorUsername' is not null`,
      [userId]
    )
    const pages = created.flatMap(({ slug, creatorUsername }) =>
      [identity.username, creatorUsername, opts.previousUsername]
        .filter((username): username is string => !!username)
        .map((username) => ({ slug, creatorUsername: username }))
    )
    return {
      counts: {
        ...renamed,
        contract_bets,
        user_contract_metrics,
        chart_annotations,
        dashboards,
        posts,
        private_users,
      },
      pages: uniqBy([...pages, ...commented], contractPath),
    }
  })

export const revalidateContractPages = async (
  pages: ContractPage[],
  concurrency = 5
) => {
  const unique = uniqBy(pages, contractPath)
  for (const batch of chunk(unique, Math.max(1, concurrency))) {
    await Promise.all(
      batch.map(async (page) => {
        try {
          await revalidateContractStaticProps(page)
        } catch (error) {
          log.error('Failed to revalidate contract page', {
            slug: page.slug,
            error,
          })
        }
      })
    )
  }
}
