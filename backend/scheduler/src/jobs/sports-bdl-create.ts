import { createScheduledEntrantMarkets } from 'shared/bdl/entrant-scheduler'
import { runMajorCreation } from 'shared/bdl/create-major-markets'
import { isProd, log } from 'shared/utils'

export async function createMajorSportsMarkets() {
  try {
    const [result, entrants] = await Promise.all([
      runMajorCreation({ role: isProd() ? 'scheduler' : 'dev' }),
      createScheduledEntrantMarkets(),
    ])
    for (const entry of result.log.filter((row) => row.status === 'error')) {
      log.error(
        `[sports-bdl-${entry.league}] ${entry.eventId ?? entry.league}: ${
          entry.reason
        }`
      )
    }
    log(
      `[sports-bdl-create] run finished: ${
        result.created + entrants.created
      } created, ${result.skipped + entrants.skipped} skipped, ${
        result.errors + entrants.errors
      } errors`
    )
  } catch (error) {
    log.error(
      `[sports-bdl-create] run finished with an error: ${String(error)}`
    )
    throw error
  }
}
