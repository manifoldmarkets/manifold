import { contractPath } from 'common/contract'
import { removeUndefinedProps } from 'common/util/object'
import { RANDOM_STRING_ALPHABET } from 'common/util/random'
import { chunk, uniq, uniqBy } from 'lodash'
import { pgp, SupabaseDirectClient } from 'shared/supabase/init'
import {
  log,
  revalidateContractStaticProps,
  revalidateStaticProps,
} from 'shared/utils'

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

// Both the preview and the writes use these parameterized predicates. Only
// the legacy copies need updating, even when more recent rows refer to this user.
export const getIdentityCachePredicates = (
  userId: string,
  identity: UserIdentity
) => {
  const { user } = getUserIdentityFields(identity)
  const bettor = {
    bettorName: identity.name,
    bettorUsername: identity.username,
  }
  // Ownership evidence in order of strength: bettorId, then the bet's owner,
  // then (legacy comments with neither) the commenter's own username. A
  // weaker signal never overrides a stronger one that names someone else.
  // The subquery qualifies contract_comments.data: contract_bets has a data
  // column too, which an unqualified reference would resolve to.
  const bettorDiff = pgp.as.format(
    `(data ? 'bettorUsername' or data ? 'bettorName') and not data @> $2:json and (
       data->>'bettorId' = $1
       or (data->>'bettorId' is null and (
         data->>'betId' in (select bet_id from contract_bets where user_id = $1)
         or (user_id = $1 and data->>'bettorUsername' = data->>'userUsername'
           and not exists (
             select 1 from contract_bets b
             where b.bet_id = contract_comments.data->>'betId' and b.user_id <> $1
           ))
       ))
     )`,
    [userId, bettor]
  )
  const legacyDiff = pgp.as.format(
    `user_id = $1 and data ?| $2::text[] and not data @> $3:json`,
    [userId, Object.keys(user), user]
  )
  return { bettor, bettorDiff, legacyDiff }
}

// Profile edits can change just one field. Leave omitted fields untouched.
export const updateUserDenormalizedFields = async (
  pg: SupabaseDirectClient,
  userId: string,
  update: Partial<UserIdentity>
) => {
  log('Updating denormalized user data on contracts...')
  const { creator, user } = getUserIdentityFields(update)
  const { rowCount: contracts } = await pg.result(
    `update contracts set data = data || $2:json
     where creator_id = $1 and not data @> $2:json`,
    [userId, creator]
  )
  log(`Updated ${contracts} contracts.`)

  const { rowCount: contract_comments } = await pg.result(
    `update contract_comments set data = data || $2:json
     where user_id = $1 and not data @> $2:json`,
    [userId, user]
  )
  log(`Updated ${contract_comments} comments.`)

  const { rowCount: old_posts } = await pg.result(
    `update old_posts set data = data || $2:json
     where creator_id = $1 and not data @> $2:json`,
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
    const { user: fields } = getUserIdentityFields(identity)
    const { bettor, bettorDiff, legacyDiff } = getIdentityCachePredicates(
      userId,
      identity
    )
    type MarketRow = { contract_id: string }

    // Legacy own bets are identifiable by the old author username only until
    // the rename. Count rows needing both changes just once in contract_comments.
    const bettorComments = await tx.manyOrNone<
      MarketRow & { alsoRenamed: boolean }
    >(
      `update contract_comments set data = data || $1:json
       where $2:raw
       returning contract_id, (user_id = $3 and not data @> $4:json) as "alsoRenamed"`,
      [bettor, bettorDiff, userId, fields]
    )
    const renamed = await updateUserDenormalizedFields(tx, userId, identity)
    const { rowCount: old_post_comments } = await tx.result(
      `update old_post_comments set data = data || $2:json
       where user_id = $1 and not data @> $2:json`,
      [userId, fields]
    )

    const updateLegacy = (table: 'contract_bets' | 'user_contract_metrics') =>
      tx.manyOrNone<MarketRow>(
        `update $1:name set data = data || $2:json where $3:raw returning contract_id`,
        [table, fields, legacyDiff]
      )

    // Even a zero-row update would fire the statement-level user_stats_bets_updated trigger.
    const hasLegacyBet = await tx.oneOrNone(
      'select 1 from contract_bets where $1:raw limit 1 for update',
      [legacyDiff]
    )
    // contract_bet_populate_cols advances updated_time on scrubbed bets, as it does on fills.
    const bets = hasLegacyBet ? await updateLegacy('contract_bets') : []
    // update_null_answer_metrics_trigger maintains the usual per-market share and loan totals.
    const metrics = await updateLegacy('user_contract_metrics')

    const values = [
      userId,
      identity.name,
      identity.username,
      identity.avatarUrl,
    ]
    const annotations = await tx.manyOrNone<MarketRow>(
      `update chart_annotations
       set creator_name = $2, creator_username = $3, creator_avatar_url = $4,
           thumbnail_url = case when thumbnail_url = creator_avatar_url then null else thumbnail_url end
       where creator_id = $1
         and (creator_name, creator_username, creator_avatar_url) is distinct from ($2, $3, $4)
       returning contract_id`,
      values
    )
    const { rowCount: dashboards } = await tx.result(
      `update dashboards
       set creator_name = $2, creator_username = $3, creator_avatar_url = $4
       where creator_id = $1
         and (creator_name, creator_username, creator_avatar_url) is distinct from ($2, $3, $4)`,
      values
    )
    const { rowCount: posts } = await tx.result(
      `update posts set user_name = $2, user_username = $3, user_avatar_url = $4
       where user_id = $1
         and (user_name, user_username, user_avatar_url) is distinct from ($2, $3, $4)`,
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

    // Pages are listed from the rows that carry this user's identity now, not
    // only the rows this run changed, so rerunning after a failed page refresh
    // refreshes the same pages again.
    const bettorContractIds = uniq(bettorComments.map((row) => row.contract_id))
    const affected = await tx.manyOrNone<ContractPage>(
      `select slug, data->>'creatorUsername' as "creatorUsername"
       from contracts
       where id in (
         select contract_id from contract_comments where user_id = $1
         union select contract_id from contract_bets
           where user_id = $1 and data ?| $3::text[]
         union select contract_id from user_contract_metrics
           where user_id = $1 and data ?| $3::text[]
         union select contract_id from chart_annotations where creator_id = $1
         union select unnest($2::text[])
       ) and slug is not null and data->>'creatorUsername' is not null`,
      [userId, bettorContractIds, Object.keys(fields)]
    )
    const postPages = await tx.manyOrNone<{ slug: string }>(
      `select distinct data->>'slug' as slug from old_posts
       where (creator_id = $1 or id in (select post_id from old_post_comments where user_id = $1))
         and data->>'slug' <> ''`,
      [userId]
    )
    const pages = created.flatMap(({ slug, creatorUsername }) =>
      [identity.username, creatorUsername, opts.previousUsername]
        .filter((username): username is string => !!username)
        .map((username) => ({ slug, creatorUsername: username }))
    )
    // /market/<slug> (profile comment links) renders the same market page
    // and is cached as its own path.
    const aliases = uniq([...pages, ...affected].map(({ slug }) => slug)).map(
      (slug) => ({ slug, creatorUsername: 'market' })
    )
    return {
      counts: {
        ...renamed,
        contract_comments:
          renamed.contract_comments +
          bettorComments.filter((row) => !row.alsoRenamed).length,
        old_post_comments,
        contract_bets: bets.length,
        user_contract_metrics: metrics.length,
        chart_annotations: annotations.length,
        dashboards,
        posts,
        private_users,
      },
      pages: uniqBy([...pages, ...affected, ...aliases], contractPath),
      postSlugs: postPages.map(({ slug }) => slug),
    }
  })

const revalidatePages = async <T extends { slug: string }>(
  pages: T[],
  revalidate: (page: T) => Promise<void>,
  concurrency: number
) => {
  for (const batch of chunk(pages, Math.max(1, concurrency))) {
    await Promise.all(
      batch.map(async (page) => {
        try {
          await revalidate(page)
        } catch (error) {
          log.error('Failed to revalidate page', { slug: page.slug, error })
        }
      })
    )
  }
}

export const revalidateContractPages = (
  pages: ContractPage[],
  concurrency = 5
) =>
  revalidatePages(
    uniqBy(pages, contractPath),
    revalidateContractStaticProps,
    concurrency
  )

export const revalidateUserPages = async (
  { pages, postSlugs }: { pages: ContractPage[]; postSlugs: string[] },
  concurrency = 5
) => {
  await revalidateContractPages(pages, concurrency)
  await revalidatePages(
    uniq(postSlugs).map((slug) => ({ slug })),
    ({ slug }) => revalidateStaticProps(`/post/${slug}`),
    concurrency
  )
}
