import { log } from 'shared/monitoring/log'
import {
  TOURNAMENT_CONFIGS,
  resolveTournamentMarkets,
} from 'shared/sports-markets'
import { ENV } from 'common/envs/constants'
import { createFailureTracker } from 'shared/ops-alerts'

// football-data.org timing out or failing with a 5xx emails on the third
// failing run in a row (30 minutes after the first, at one run every 15);
// the next run retries meanwhile. Any other error emails at once.
const providerFailures = createFailureTracker({
  label: '[sports-resolve]',
  afterFailures: 3,
})
// A finished match whose market didn't settle (its resolution threw, or no
// answer matches the winner) is mana not paid out: an email at once, per
// market, then hourly while it keeps failing.
const settlementFailures = createFailureTracker({
  label: '[sports-resolve] settlement',
  afterFailures: 1,
})
const isProviderBlip = (e: unknown) =>
  e instanceof Error &&
  (e.name === 'TimeoutError' ||
    e.name === 'AbortError' ||
    /^football-data\.org \S+ → 5\d\d\b/.test(e.message))

export async function resolveSportsMarkets() {
  const apiKey = process.env.FOOTBALL_DATA_API_KEY ?? ''
  if (!apiKey) {
    log.warn('[sports-resolve] FOOTBALL_DATA_API_KEY not set — skipping')
    return
  }

  for (const config of Object.values(TOURNAMENT_CONFIGS)) {
    const creatorId =
      ENV === 'DEV'
        ? config.manifoldSportsUserId.dev
        : config.manifoldSportsUserId.prod

    if (creatorId.startsWith('TODO_')) {
      log.warn(
        `[sports-resolve] ${config.footballDataCode}: manifoldSportsUserId not configured — skipping`
      )
      continue
    }

    try {
      const {
        resolved,
        skipped,
        errors,
        log: entries,
      } = await resolveTournamentMarkets(config, apiKey)
      for (const e of entries) {
        const key = e.contractId ?? e.question
        if (e.status === 'error')
          settlementFailures.fail(
            key,
            `[sports-resolve] ${config.footballDataCode}: ${
              e.contractId ?? 'a market'
            } ("${e.question}") finished but didn't settle: ${e.result}`,
            { props: { contractId: e.contractId } }
          )
        else if (e.status === 'resolved') settlementFailures.succeed(key)
      }
      // Only a clean run ends a provider streak.
      if (errors === 0) providerFailures.succeed(config.footballDataCode)
      log(
        `[sports-resolve] ${config.footballDataCode}: resolved=${resolved} skipped=${skipped} errors=${errors}`
      )
    } catch (e) {
      const line = `[sports-resolve] ${
        config.footballDataCode
      }: unexpected error — ${(e as Error).message}`
      if (isProviderBlip(e))
        providerFailures.fail(config.footballDataCode, line)
      else log.error(line)
    }
  }
}
