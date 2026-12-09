import { uniq } from 'lodash'
import { ITask } from 'pg-promise'
import { pgp } from './init'

// Replaces a dashboard's topics. Assumes the dashboard exists and the user may
// edit it. Run it inside the caller's transaction and await it: each statement
// is awaited here in turn, so a failure reaches the caller and rolls the
// transaction back instead of being lost.
export const updateDashboardGroups = async (
  dashboardId: string,
  groupsIds: string[],
  txn: ITask<{}>
) => {
  // delete all dashboard_groups
  await txn.none(`delete from dashboard_groups where dashboard_id = $1`, [
    dashboardId,
  ])

  // The same topic twice would break the table's primary key.
  const ids = uniq(groupsIds)
  if (ids.length) {
    // insert each group into dashboard_groups
    const cs = new pgp.helpers.ColumnSet(['dashboard_id', 'group_id'], {
      table: 'dashboard_groups',
    })
    const query = pgp.helpers.insert(
      ids.map((g) => ({ dashboard_id: dashboardId, group_id: g })),
      cs
    )
    await txn.none(query)
  }
  return ids
}
