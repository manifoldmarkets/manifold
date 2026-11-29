import {
  DEFAULT_ESPORTS_TOURNAMENTS,
  isEsportsLeague,
} from 'common/bdl/esports-tournaments'
import type { EntrantLeague } from './entrant-markets'
import { readEsportsResults } from './esports-winners'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { MINUTE_MS } from 'common/util/time'
import { createSupabaseDirectClient } from '../supabase/init'
import { log } from '../utils'
import {
  entrantClient,
  ENTRANT_READERS,
  participantLeagues,
} from './entrant-readers'
import { pollFundedEntrants } from './entrant-result-watch'

const resultLeagues = [
  ...participantLeagues,
  ...Object.keys(DEFAULT_ESPORTS_TOURNAMENTS).filter(isEsportsLeague),
]
const progress = new Map<
  EntrantLeague,
  { after: string; running: boolean; next: number }
>()

/** Each sport has its own cursor and deadline so a slow card does not hold the Odds score tick. */
export function refreshScheduledEntrantResults() {
  if (
    !isSportsBdlEnabled() ||
    !(process.env.BALLDONTLIE_API_KEY || process.env.BDL_FIXTURE_DIR)
  )
    return
  for (const league of resultLeagues) {
    const state = progress.get(league) ?? { after: '', running: false, next: 0 }
    if (state.running || state.next > Date.now()) continue
    progress.set(league, state)
    state.running = true
    const expires = Date.now() + 3 * MINUTE_MS
    const active = () => isSportsBdlEnabled() && Date.now() < expires
    const run = async () => {
      const client = entrantClient(league, async () => active())
      state.after = await pollFundedEntrants(
        createSupabaseDirectClient(),
        league,
        (funded) =>
          isEsportsLeague(league)
            ? readEsportsResults(client, league, funded)
            : ENTRANT_READERS[league].results(client, funded),
        state.after,
        isSportsBdlEnabled,
        active
      )
    }
    void run()
      .catch(() =>
        log.error('[sports-bdl] participant watch failed', { league })
      )
      .finally(() => {
        state.next = Date.now() + (state.after ? 0 : MINUTE_MS)
        state.running = false
      })
  }
}
