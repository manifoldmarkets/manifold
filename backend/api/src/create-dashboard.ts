import { createSupabaseDirectClient } from 'shared/supabase/init'
import { z } from 'zod'
import { APIError, authEndpoint, validate } from './helpers/endpoint'
import { DashboardItemSchema } from 'common/api/zod-types'
import { slugify } from 'common/util/slugify'
import { randomString } from 'common/util/random'
import { updateDashboardGroups } from 'shared/supabase/dashboard'
import { MAX_DASHBOARD_TITLE_LENGTH } from 'common/dashboard'
import { getUser, log } from 'shared/utils'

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

  let slug = slugify(title)
  const data = await pg.manyOrNone(
    `select slug from dashboards where slug = $1`,
    [slug]
  )

  if (data && data.length > 0) {
    slug = `${slug}-${randomString(8)}`
  }

  const user = await getUser(auth.uid)
  if (!user) {
    throw new APIError(404, 'User not found')
  }

  // The dashboard and its topics are created together: if a topic cannot be
  // added, no half-made dashboard is left behind holding the slug.
  const { id } = await pg.tx(async (txn) => {
    const dashboard = await txn.one<{ id: string }>(
      `insert into dashboards(slug, creator_id, title, items, creator_username, creator_name, creator_avatar_url)
      values ($1, $2, $3,$4, $5, $6, $7)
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
    await updateDashboardGroups(dashboard.id, topics, txn)
    return dashboard
  })

  return { id: id, slug: slug }
})
