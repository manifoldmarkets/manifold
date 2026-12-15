import {
  APIError,
  authEndpoint,
  validate,
  hasModeratorSession,
  requireSignedInSession,
} from './helpers/endpoint'
import { getActiveUserBans } from './helpers/rate-limit'
import { z } from 'zod'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import { getContractIdFromSlug } from 'shared/supabase/contracts'
import { isUserBanned } from 'common/ban-utils'
import { isAdminId, isModId } from 'common/envs/constants'
import { getUser } from 'shared/utils'
import { broadcastTVScheduleUpdate } from 'shared/websockets/helpers'
import { isTVElectionBoardInput, TV_ELECTION_BOARD_ID } from 'common/tv'

// tv_schedule.id is a serial integer; anything else is refused up front.
const eventIdSchema = z.string().regex(/^\d{1,9}$/, 'Invalid TV event id')

// What an edit or delete reports about the event it named. Both come from the
// statement that did the write, with the event's row locked, so "it existed
// but was not written" can only mean the caller may not change it. (A second
// query to tell the two apart could see an event created in between.)
type WriteResult = { existed: boolean; written: boolean }

const throwUnlessWritten = ({ existed, written }: WriteResult) => {
  if (written) return
  if (!existed) throw new APIError(404, 'TV event not found')
  throw new APIError(
    403,
    'Only the creator of a TV event, a mod or an admin can change it'
  )
}

// A TV event is public content (a title and an embedded stream), so only an
// account that may post can schedule or edit one. There is no shared helper
// for this question; this is the check the private-message endpoints make
// (create-private-user-message.ts): the account exists, is not deleted, and
// has neither the older isBannedFromPosting flag nor an active posting ban.
// Account deletion sets that flag, and a deleted account's session can still
// authenticate.
const throwIfCannotPost = async (pg: SupabaseDirectClient, userId: string) => {
  const user = await getUser(userId, pg)
  if (!user) throw new APIError(401, 'Your account was not found')
  if (user.userDeleted) {
    throw new APIError(403, 'Your account has been deleted')
  }
  const bans = await getActiveUserBans(userId, pg)
  if (user.isBannedFromPosting || isUserBanned(bans, 'posting')) {
    throw new APIError(403, 'You are banned from posting')
  }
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

  if (tvSettings.isFeatured && (isModId(auth.uid) || isAdminId(auth.uid)))
    requireSignedInSession(auth, 'feature a TV event')
  const isMod = hasModeratorSession(auth)
  const isFeatured = isMod && tvSettings.isFeatured

  await throwIfCannotPost(pg, auth.uid)

  // "election" schedules the live election board instead of a single market.
  const contractId = isTVElectionBoardInput(slug)
    ? TV_ELECTION_BOARD_ID
    : await getContractIdFromSlug(pg, slug)

  if (id) {
    // Only the event's creator, a mod or an admin may change it: the rule is
    // on the update itself.
    const result = await pg.one<WriteResult>(
      `with target as (
        select id from tv_schedule where id = $8 for update
      ),
      written as (
        update tv_schedule
        set contract_id = $1, stream_id = $2, source = $3, title = $4,
          start_time = $5, end_time = $6, is_featured = $7
        where id in (select id from target) and ($9 or creator_id = $10)
        returning id
      )
      select
        exists (select 1 from target) as existed,
        exists (select 1 from written) as written`,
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
    throwUnlessWritten(result)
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

  const result = await pg.one<WriteResult>(
    `with target as (
      select id from tv_schedule where id = $1 for update
    ),
    written as (
      delete from tv_schedule
      where id in (select id from target) and ($2 or creator_id = $3)
      returning id
    )
    select
      exists (select 1 from target) as existed,
      exists (select 1 from written) as written`,
    [id, hasModeratorSession(auth), userId]
  )
  throwUnlessWritten(result)

  broadcastTVScheduleUpdate()
  return { status: 'success' }
})
