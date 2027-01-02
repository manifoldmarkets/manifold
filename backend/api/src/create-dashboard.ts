import { createSupabaseDirectClient } from 'shared/supabase/init'
import { z } from 'zod'
import { APIError, authEndpoint, validate } from './helpers/endpoint'
import { throwIfBannedFromAction } from './helpers/rate-limit'
import { DashboardItemSchema } from 'common/api/zod-types'
import { slugify } from 'common/util/slugify'
import { randomString } from 'common/util/random'
import { updateDashboardGroups } from 'shared/supabase/dashboard'
import { MAX_DASHBOARD_TITLE_LENGTH } from 'common/dashboard'
import { getUser, log } from 'shared/utils'

const MAX_SLUG_ATTEMPTS = 5

const schema = z
  .object({
    title: z.string().min(1).max(MAX_DASHBOARD_TITLE_LENGTH),
    items: z.array(DashboardItemSchema),
    topics: z.array(z.string()),
  })
  .strict()

export const createdashboard = authEndpoint(async (req, auth) => {
  const { title, items, topics } = validate(schema, req.body)

  log('creating dashboard')
  const pg = createSupabaseDirectClient()
  await throwIfBannedFromAction(auth.uid, 'post', pg)

  const baseSlug = slugify(title)
  const existing = await pg.manyOrNone(
    `select slug from dashboards where slug = $1`,
    [baseSlug]
  )

  const user = await getUser(auth.uid)
  if (!user) {
    throw new APIError(404, 'User not found')
  }

  // The dashboard and its topics are created together: if a topic cannot be
  // added, no half-made dashboard is left behind holding the slug.
  return pg.tx(async (txn) => {
    for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt++) {
      const slug =
        attempt === 0 && existing.length === 0
          ? baseSlug
          : `${baseSlug}-${randomString(8)}`
      const dashboard = await txn.oneOrNone<{ id: string; slug: string }>(
        `insert into dashboards(slug, creator_id, title, items, creator_username, creator_name, creator_avatar_url)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (slug) do nothing
         returning id, slug`,
        [
          slug,
          auth.uid,
          title,
          JSON.stringify(items),
          user.username,
          user.name,
          user.avatarUrl,
        ]
      )
      if (dashboard) {
        await updateDashboardGroups(dashboard.id, topics, txn)
        return dashboard
      }
    }
    throw new APIError(
      500,
      `Could not create a unique dashboard slug after ${MAX_SLUG_ATTEMPTS} attempts`
    )
  })
})
