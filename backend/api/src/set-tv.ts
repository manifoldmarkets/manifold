import { APIError, authEndpoint, validate } from './helpers/endpoint'
import { getActiveUserBans } from './helpers/rate-limit'
import { z } from 'zod'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import { getContractIdFromSlug } from 'shared/supabase/contracts'
import { isUserBanned } from 'common/ban-utils'
import { isAdminId, isModId } from 'common/envs/constants'
import { broadcastTVScheduleUpdate } from 'shared/websockets/helpers'
import { isTVElectionBoardInput, TV_ELECTION_BOARD_ID } from 'common/tv'

// tv_schedule.id is a serial integer; anything else is refused up front.
const eventIdSchema = z.string().regex(/^\d{1,9}$/, 'Invalid TV event id')

const canModerateTV = (userId: string) => isModId(userId) || isAdminId(userId)

// An update or delete that matched no row: either the event does not exist,
// or it belongs to someone else and the caller is not a mod or admin.
const throwMissingOrNotAllowed = async (
  pg: SupabaseDirectClient,
  id: string
): Promise<never> => {
  const event = await pg.oneOrNone(`select 1 from tv_schedule where id = $1`, [
    id,
  ])
  if (!event) throw new APIError(404, 'TV event not found')
  throw new APIError(
    403,
    'Only the creator of a TV event, a mod or an admin can change it'
  )
}

const schema = z.object({
  id: eventIdSchema.optional(),
  slug: z.string(),
  streamId: z.string(),
  source: z.union([
    z.literal('youtube'),
    z.literal('twitch'),
    z.literal('twitter'),
  ]),
  title: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  isFeatured: z.boolean(),
})

export const settv = authEndpoint(async (req, auth) => {
  const tvSettings = validate(schema, req.body)

  const pg = createSupabaseDirectClient()

  const { id, slug, streamId, source, title, startTime, endTime } = tvSettings

  const isMod = canModerateTV(auth.uid)
  const isFeatured = isMod && tvSettings.isFeatured

  // A TV event is public content (a title and an embedded stream), so a
  // posting ban covers scheduling and editing one.
  const bans = await getActiveUserBans(auth.uid, pg)
  if (isUserBanned(bans, 'posting')) {
    throw new APIError(403, 'You are banned from posting')
  }

  // "election" schedules the live election board instead of a single market.
  const contractId = isTVElectionBoardInput(slug)
    ? TV_ELECTION_BOARD_ID
    : await getContractIdFromSlug(pg, slug)

  if (id) {
    // Only the event's creator, a mod or an admin may change it.
    const updated = await pg.oneOrNone(
      `update tv_schedule
      set contract_id = $1, stream_id = $2, source = $3, title = $4,
        start_time = $5, end_time = $6, is_featured = $7
      where id = $8 and ($9 or creator_id = $10)
      returning id`,
      [
        contractId,
        streamId,
        source,
        title,
        startTime,
        endTime,
        isFeatured,
        id,
        isMod,
        auth.uid,
      ]
    )
    if (!updated) await throwMissingOrNotAllowed(pg, id)
    return { status: 'success' }
  }

  await pg.none(
    'INSERT INTO tv_schedule (creator_id, contract_id, stream_id, source, title, start_time, end_time, is_featured) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [
      auth.uid,
      contractId,
      streamId,
      source,
      title,
      startTime,
      endTime,
      isFeatured,
    ]
  )
  broadcastTVScheduleUpdate()

  return { status: 'success' }
})

const deleteSchema = z.object({
  id: eventIdSchema,
})

export const deletetv = authEndpoint(async (req, auth) => {
  const { id } = validate(deleteSchema, req.body)
  const userId = auth.uid

  const pg = createSupabaseDirectClient()

  const deleted = await pg.oneOrNone(
    `delete from tv_schedule
    where id = $1 and ($2 or creator_id = $3)
    returning id`,
    [id, canModerateTV(userId), userId]
  )
  if (!deleted) await throwMissingOrNotAllowed(pg, id)

  broadcastTVScheduleUpdate()
  return { status: 'success' }
})
