import { UserReport } from 'common/report'
import { throwErrorIfNotMod } from 'shared/helpers/auth'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { type APIHandler } from './helpers/endpoint'

// The open (not yet dismissed) user reports, for the mod and admin report
// pages. The reports table is closed to browser clients, so this is the only
// way to read it.
//
// Reports are ordered by time, then id. created_time is nullable, so a report
// with no time is ordered as the epoch (1970-01-01): every row has a place in
// the order. Each row carries that ordering time as sort_time, which with the
// id is the cursor for the next page; created_time itself stays null.
//
// The cursor carries ids of 1 to 200 characters and times in the years 0001 to
// 9999. Every report filed through the API fits. A row put in directly under
// the old browser insert policy might not, and the list cannot page past one:
// the reports migration has the query that counts them.
export const getUserReports: APIHandler<'get-user-reports'> = async (
  props,
  auth
) => {
  throwErrorIfNotMod(auth.uid)
  const { limit, offset, order, cursorTime, cursorId } = props
  const [direction, after] = order === 'asc' ? ['asc', '>'] : ['desc', '<']

  const pg = createSupabaseDirectClient()
  const reports = await pg.manyOrNone<UserReport>(
    `
    select
      r.id,
      r.user_id,
      r.content_owner_id,
      r.content_type,
      r.content_id,
      r.description,
      r.parent_id,
      r.parent_type,
      r.dismissed_by_user_id,
      to_char(r.created_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_time,
      to_char(r.sort_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as sort_time
    from (
      select *, coalesce(created_time, 'epoch'::timestamptz) as sort_time
      from reports
      where dismissed_by_user_id is null
    ) r
    where
      $3::timestamptz is null
      or (r.sort_time, r.id) ${after} ($3::timestamptz, $4::text)
    order by r.sort_time ${direction}, r.id ${direction}
    limit $1
    offset $2
  `,
    [limit, offset, cursorTime ?? null, cursorId ?? null]
  )

  return { reports }
}
