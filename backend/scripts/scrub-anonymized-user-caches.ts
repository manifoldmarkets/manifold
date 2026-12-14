// Dry run by default. Use --user-ids=a,b to restrict the run, --apply to
// write, and --apply --user-ids=a,b --clear-emails to remove recovery emails.
import { uniq } from 'lodash'
import { parseArgs } from 'node:util'
import {
  getIdentityCachePredicates,
  getUserIdentityFields,
  isAnonymizedIdentity,
  revalidateUserPages,
  scrubUserIdentityCaches,
  UserIdentity,
} from 'shared/anonymize-user-caches'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { runScript } from './run-script'

type Candidate = UserIdentity & { id: string }

const preview = (pg: SupabaseDirectClient, candidate: Candidate) => {
  const { id, name, username, avatarUrl } = candidate
  const { creator, user } = getUserIdentityFields(candidate)
  const { bettorDiff, legacyDiff } = getIdentityCachePredicates(id, candidate)
  // Compare only the fields the scrub writes. Never load either address.
  return pg.one(
    `select
       (select count(*) from contracts
        where creator_id = $1 and not data @> $2:json) as contracts,
       (select count(*) from contract_comments
        where (user_id = $1 and not data @> $3:json) or ($4:raw)) as contract_comments,
       (select count(*) from old_posts
        where creator_id = $1 and not data @> $2:json) as old_posts,
       (select count(*) from old_post_comments
        where user_id = $1 and not data @> $3:json) as old_post_comments,
       (select count(*) from contract_bets where $8:raw) as contract_bets,
       (select count(*) from user_contract_metrics where $8:raw) as user_contract_metrics,
       (select count(*) from chart_annotations
        where creator_id = $1 and (creator_name, creator_username, creator_avatar_url)
          is distinct from ($5, $6, $7)) as chart_annotations,
       (select count(*) from dashboards
        where creator_id = $1 and (creator_name, creator_username, creator_avatar_url)
          is distinct from ($5, $6, $7)) as dashboards,
       (select count(*) from posts
        where user_id = $1 and (user_name, user_username, user_avatar_url)
          is distinct from ($5, $6, $7)) as posts,
       case when exists (select 1 from private_users where id = $1 and data ? 'email')
         then 'yes' else 'no' end as email,
       case when exists (select 1 from private_users where id = $1 and data ? 'old_e_mail')
         then 'yes' else 'no' end as old_e_mail`,
    [id, creator, user, bettorDiff, name, username, avatarUrl, legacyDiff]
  )
}

export const scrubAnonymizedUserCaches = async (
  pg: SupabaseDirectClient,
  args: string[]
) => {
  const { values } = parseArgs({
    args,
    options: {
      apply: { type: 'boolean' },
      'clear-emails': { type: 'boolean' },
      'user-ids': { type: 'string', multiple: true },
    },
  })
  const clearEmail = !!values['clear-emails']
  if (clearEmail && !values.apply)
    throw new Error('--clear-emails requires --apply')

  const ids = values['user-ids']
    ? uniq(
        values['user-ids'].flatMap((list) =>
          list.split(',').map((id) => id.trim())
        )
      )
    : null
  if (ids?.includes('')) throw new Error('Empty id in --user-ids')
  if (clearEmail && !ids) throw new Error('--clear-emails requires --user-ids')

  const candidates = await pg.manyOrNone<Candidate>(
    `select id, name, username, coalesce(data->>'avatarUrl', '') as "avatarUrl"
     from users
     where username like $1 and (data->>'userDeleted')::boolean
       and coalesce(data->>'avatarUrl', '') = ''
       and ($2::text[] is null or id = any($2::text[]))
     order by id`,
    ['deleted\\_%', ids]
  )
  const users = candidates.filter(({ username, name }) =>
    isAnonymizedIdentity(username, name)
  )
  // Validate the entire list before writing anything, including missing ids.
  if (ids && users.length !== ids.length)
    throw new Error(
      'Every requested id must belong to an anonymized, deleted user with a blank avatar.'
    )

  console.log(
    values.apply ? 'Applying scrub' : 'Dry run',
    users.length,
    'users'
  )
  for (const user of users) {
    const { id, name, username, avatarUrl } = user
    if (!values.apply) {
      console.log(id, username, await preview(pg, user))
      continue
    }

    const affected = await pg.tx(async (tx) => {
      // Earlier users' revalidations can take time. Refuse to write a stale
      // identity if this account was restored or renamed in the meantime.
      const unchanged = await tx.oneOrNone(
        `select 1 from users
         where id = $1 and (data->>'userDeleted')::boolean
           and name = $2 and username = $3 and coalesce(data->>'avatarUrl', '') = $4
         for update`,
        [id, name, username, avatarUrl]
      )
      if (!unchanged)
        throw new Error(`User ${id} changed since selection. Stopping.`)
      return scrubUserIdentityCaches(tx, id, user, { clearEmail })
    })
    console.log(id, username, affected.counts)
    await revalidateUserPages(affected)
  }
}

if (require.main === module)
  runScript(({ pg }) => scrubAnonymizedUserCaches(pg, process.argv.slice(2)))
