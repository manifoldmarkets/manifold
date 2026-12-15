import { createSupabaseDirectClient } from 'shared/supabase/init'
import { log, revalidateStaticProps } from 'shared/utils'
import { DashboardItemSchema } from 'common/api/zod-types'
import { z } from 'zod'
import { APIError, authEndpoint, validate } from './helpers/endpoint'
import { throwIfBannedFromAction } from './helpers/rate-limit'
import { isAdminId, isModId } from 'common/envs/constants'
import { updateDashboardGroups } from 'shared/supabase/dashboard'
import { MAX_DASHBOARD_TITLE_LENGTH } from 'common/dashboard'
import { track } from 'shared/analytics'

const schema = z
  .object({
    title: z.string().min(1).max(MAX_DASHBOARD_TITLE_LENGTH),
    dashboardId: z.string(),
    items: z.array(DashboardItemSchema),
    topics: z.array(z.string()),
  })
  .strict()

export const updatedashboard = authEndpoint(async (req, auth) => {
  const { title, dashboardId, items, topics } = validate(schema, req.body)

  log('updating dashboard')

  const isMod = isAdminId(auth.uid) || isModId(auth.uid)

  const pg = createSupabaseDirectClient()
  await throwIfBannedFromAction(auth.uid, 'post', pg)

  // Both steps are awaited inside the transaction: if either fails, neither is
  // kept and the error reaches the caller.
  const updatedDashboard = await pg.tx(async (txn) => {
    const dashboard = await txn.oneOrNone(
      `update dashboards
      set items = $1,
      title = $2
      where id = $3
      ${isMod ? '' : 'and creator_id = $4'}
      returning *`,
      [JSON.stringify(items), title, dashboardId, auth.uid]
    )
    // No such dashboard, or not the caller's to edit (only its creator, a mod
    // or an admin may). Stop before its topics are touched.
    if (!dashboard) {
      throw new APIError(404, 'Dashboard not found, or you cannot edit it')
    }

    const savedTopics = await updateDashboardGroups(dashboardId, topics, txn)
    return { ...dashboard, topics: savedTopics }
  })

  track(auth.uid, 'update-dashboard', {
    dashboardId,
    title,
    items,
    topics,
  })

  await revalidateStaticProps(`/news/${updatedDashboard.slug}`)
  await revalidateStaticProps(`/politics/${updatedDashboard.slug}`)

  return { updateDashboard: updatedDashboard }
})
