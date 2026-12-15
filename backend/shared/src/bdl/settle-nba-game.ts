import { getApiUrl } from 'common/api/utils'
import { isEqual, isMatch } from 'lodash'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { isMultiCpmm } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import {
  NBA_CORRECTION_WINDOW_MS,
  nbaFirstResolution,
} from './nba-result-watch'
import { sportsCreator } from '../odds-markets'
import { resolveMarketHelper } from '../resolve-market-helpers'
import type { SupabaseDirectClient } from '../supabase/init'
import { getContract, LOCAL_DEV, log } from '../utils'
import {
  createFailureTracker,
  DIGEST_TAG,
  isSerializationFailure,
  retrySerializationFailures,
} from '../ops-alerts'
import {
  fundedSports,
  FUNDED_RESULT_LEAGUES,
  FundedSportsContract,
  sportsResultFrom,
  sportsPayoutArgs,
} from './sports-result'

function initialResult(c: FundedSportsContract) {
  const o = c.sportsFinalObservation
  if (
    c.isResolved ||
    c.resolution != null ||
    c.sportsPendingCorrection ||
    !o ||
    !isMatch(c, o) ||
    typeof c.closeTime !== 'number' ||
    !Number.isSafeInteger(c.closeTime) ||
    (c.sportsFinalCutoffTime === undefined
      ? c.closeTime >= o.sportsLiveUpdatedTime
      : c.closeTime !== c.sportsFinalCutoffTime || c.closeTime >= Date.now())
  )
    return
  return sportsResultFrom(c, o)
}

async function correct(id: string) {
  const address = new URL(getApiUrl('internal-sports-correction'))
  if (
    LOCAL_DEV &&
    !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname)
  ) {
    throw new Error('Local sports correction requires a loopback API')
  }
  const apiSecret = process.env.API_SECRET
  if (!apiSecret) throw new Error('Missing internal API credentials')
  const res = await fetch(address, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiSecret, contractId: id }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error('sports correction returned HTTP ' + res.status)
}

export async function settleMajorGame(
  pg: SupabaseDirectClient,
  id: string,
  pendingNotice = false,
  onTransactionState?: (state: 'started' | 'committed') => void
) {
  if (!isSportsBdlEnabled()) return
  const c: FundedSportsContract | undefined = await getContract(pg, id)
  if (!c || c.id !== id || !isMultiCpmm(c)) return
  if (
    pendingNotice ||
    c.sportsPendingCorrection ||
    c.sportsCorrectionObservation
  )
    return correct(id)
  const result = initialResult(c)
  if (!result) return
  const creator = await sportsCreator()
  if (creator.id !== c.creatorId || !isSportsBdlEnabled()) return
  await resolveMarketHelper(
    c,
    creator,
    creator,
    sportsPayoutArgs(result),
    onTransactionState,
    async (current: FundedSportsContract, tx) => {
      if (
        !isSportsBdlEnabled() ||
        current.id !== id ||
        current.creatorId !== creator.id ||
        current.closeTime !== c.closeTime ||
        !isEqual(current.sportsFinalObservation, c.sportsFinalObservation) ||
        !isEqual(initialResult(current), result) ||
        (await tx.oneOrNone(
          `select 1 from contracts c where c.id=$1 and ${nbaFirstResolution} is not null`,
          [id]
        )) ||
        !isSportsBdlEnabled()
      )
        throw new Error('NBA final changed or settlement disabled')
    }
  )
}

const CORRECTION_RETRY_GRACE_MS = 4 * 24 * 3600_000

// A market whose payout keeps losing serialization races or deadlocks (after
// the in-run retries) emails once it has kept failing for 15 minutes. Any
// other settlement failure emails at once.
const settlementFailures = createFailureTracker({
  label: '[sports-bdl-major] settlement of',
  afterMs: 15 * 60_000,
})

export async function settlePendingMajorGames(
  pg: SupabaseDirectClient,
  afterId = '',
  leagues: readonly string[] = FUNDED_RESULT_LEAGUES
) {
  if (!isSportsBdlEnabled()) return ''
  const rows = await pg.manyOrNone<{ id: string; pendingNotice: boolean }>(
    `select id, exists(select 1 from sports_resolution_notices n where n.contract_id=c.id) as "pendingNotice" from contracts c where creator_id = any($1) and id > $2
      and token = 'MANA' and visibility = 'public' and deleted is not true
      and (data @> $3::jsonb or data @> '{"sportsProvider":"bdl","sportsLeagueKey":"pga","sportsMarketType":"winner","sportsStartKnown":true}'::jsonb)
      and data->>'sportsLeagueKey'=any($4::text[]) and data ? 'sportsFundedAnswerIds'
      and (data ? 'sportsPendingCorrection'
        or (data ? 'sportsCorrectionObservation' and coalesce((data->>'sportsFirstResolutionTime')::numeric, 0) > $5::bigint)
        or (resolution is null and close_time <= now() and data ? 'sportsFinalObservation' and ${nbaFirstResolution} is null)
        or exists(select 1 from sports_resolution_notices n where n.contract_id=c.id))
      order by id limit 20`,
    [
      MANIFOLD_SPORTS_USER_IDS,
      afterId,
      JSON.stringify(fundedSports),
      leagues,
      // A correction that can't apply (for example after a moderator's split
      // resolution) stops costing a provider read a few days after the window.
      Date.now() - NBA_CORRECTION_WINDOW_MS - CORRECTION_RETRY_GRACE_MS,
    ]
  )
  for (const { id, pendingNotice } of rows) {
    if (!isSportsBdlEnabled()) break
    // Once the payout commits, a failure is in a post-commit step (which a
    // retry would skip, the market being resolved): no retry, and it emails.
    let committed = false
    try {
      // A serialization failure or deadlock rolled the payout's transaction
      // back, so another try (which reads the market afresh, and skips it once
      // resolved) is safe right away.
      await retrySerializationFailures(
        () =>
          settleMajorGame(pg, id, pendingNotice, (state) => {
            if (state === 'committed') committed = true
          }),
        {
          canRetry: () => !committed,
          onRetry: (error, attempt) =>
            log.warn(
              `[sports-bdl-major] ${id}: serialization failure. Trying again (try ${
                attempt + 1
              } of 3). ${error}`,
              DIGEST_TAG
            ),
        }
      )
      settlementFailures.succeed(id)
    } catch (error) {
      if (isSerializationFailure(error) && !committed)
        settlementFailures.fail(
          id,
          '[sports-bdl-major] settlement failed for ' +
            id +
            ' after 3 tries: ' +
            error
        )
      else
        log.error(
          '[sports-bdl-major] settlement failed for ' + id + ': ' + error
        )
    }
  }
  return rows.length === 20 ? rows[rows.length - 1].id : ''
}

export const settleNbaGame = (pg: SupabaseDirectClient, id: string) =>
  settleMajorGame(pg, id)
export const settlePendingNbaGames = (pg: SupabaseDirectClient, after = '') =>
  settlePendingMajorGames(pg, after, ['nba'])
