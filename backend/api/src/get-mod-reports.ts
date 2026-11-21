import { ModReport } from 'common/mod-report'
import { type APIHandler } from './helpers/endpoint'
import { throwErrorIfNotMod } from 'shared/helpers/auth'
import { createSupabaseDirectClient } from 'shared/supabase/init'

export const getModReports: APIHandler<'get-mod-reports'> = async (
  props,
  auth
) => {
  // Mod reports carry mod notes and the reported comment: mods and admins only.
  throwErrorIfNotMod(auth.uid)
  const pg = createSupabaseDirectClient()
  const { statuses, limit, offset, count, order, cursorTime, cursorId } = props
  const direction = order === 'asc' ? 'asc' : 'desc'

  if (statuses.length === 0) {
    return { status: 'success', count: 0, reports: [] }
  }

  if (count) {
    const total = await pg.one<{ count: number }>(
      `
      select count(*) as count from mod_reports mr where mr.status in ($1:list)
    `,
      [statuses]
    )
    return { status: 'success', count: total.count, reports: [] }
  }

  const reports = await pg.manyOrNone<ModReport>(
    `
    select
      mr.*,
      to_char(mr.created_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_time,
      cc.data->'content' as comment_content,
      c.question as contract_question,
      c.slug as contract_slug,
      creator.username as creator_username,
      owner.username as owner_username,
      owner.data->>'avatarUrl' as owner_avatar_url,
      owner.name as owner_name,
      (owner.data->>'isBannedFromPosting')::boolean as owner_is_banned_from_posting
    from mod_reports mr
    join contract_comments cc on cc.comment_id = mr.comment_id
    join contracts c on c.id = mr.contract_id
    join users creator on creator.id = c.creator_id
    join users owner on owner.id = mr.user_id
    where mr.status in ($1:list)
      and ($4::timestamptz is null or
        (mr.created_time, mr.report_id) ${order === 'asc' ? '>' : '<'}
        ($4::timestamptz, $5::int))
    order by mr.created_time ${direction}, mr.report_id ${direction}
    limit $2
    offset $3
  `,
    [statuses, limit, offset, cursorTime ?? null, cursorId ?? null]
  )

  return { status: 'success', reports }
}
