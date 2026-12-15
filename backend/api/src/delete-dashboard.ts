import { z } from 'zod'

import { isAdminId, isModId } from 'common/envs/constants'
import {
  APIError,
  authEndpoint,
  validate,
  requireSignedInSession,
} from './helpers/endpoint'
import { createSupabaseClient } from 'shared/supabase/init'
import { track } from 'shared/analytics'

const schema = z
  .object({
    dashboardId: z.string(),
  })
  .strict()

export const deletedashboard = authEndpoint(async (req, auth) => {
  const { dashboardId } = validate(schema, req.body)

  if (!isAdminId(auth.uid) && !isModId(auth.uid)) {
    throw new APIError(403, 'You are not an admin or mod')
  }

  requireSignedInSession(auth, 'delete a dashboard')
  const db = createSupabaseClient()

  const { error } = await db
    .from('dashboards')
    .update({ visibility: 'deleted', importance_score: 0 })
    .eq('id', dashboardId)

  if (error) {
    throw new APIError(500, 'Failed to delete dashboard' + error.message)
  }

  track(auth.uid, 'delete-dashboard', { dashboardId })

  return { status: 'success' }
})
