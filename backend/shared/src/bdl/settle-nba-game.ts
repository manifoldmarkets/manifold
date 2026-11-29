import { getApiUrl } from 'common/api/utils'
import { isEqual, isMatch } from 'lodash'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { isMultiCpmm } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { nbaFirstResolution } from './nba-result-watch'
import { sportsCreator } from '../odds-markets'
import { resolveMarketHelper } from '../resolve-market-helpers'
import type { SupabaseDirectClient } from '../supabase/init'
import { getContract, LOCAL_DEV, log } from '../utils'
import {
  fundedNba,
  FundedNbaContract,
  nbaResultFrom,
  sportsPayoutArgs,
} from './sports-result'

function initialResult(c: FundedNbaContract) {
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
  return nbaResultFrom(c, o)
}

async function correct(id: string) {
  const address = new URL(getApiUrl('internal-sports-correction'))
  if (
    LOCAL_DEV &&
    !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname)
  ) {
    throw new Error('Local NBA correction requires a loopback API')
  }
  const apiSecret = process.env.API_SECRET
  if (!apiSecret) throw new Error('Missing internal API credentials')
  const res = await fetch(address, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiSecret, contractId: id }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error('NBA correction returned HTTP ' + res.status)
}

export async function settleNbaGame(
  pg: SupabaseDirectClient,
  id: string,
  pendingNotice = false
) {
  if (!isSportsBdlEnabled()) return
  const c: FundedNbaContract | undefined = await getContract(pg, id)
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
    undefined,
    async (current: FundedNbaContract, tx) => {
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

export async function settlePendingNbaGames(
  pg: SupabaseDirectClient,
  afterId = ''
) {
  if (!isSportsBdlEnabled()) return ''
  const rows = await pg.manyOrNone<{ id: string; pendingNotice: boolean }>(
    `select id, exists(select 1 from sports_resolution_notices n where n.contract_id=c.id) as "pendingNotice" from contracts c where creator_id = any($1) and id > $2
      and token = 'MANA' and visibility = 'public' and deleted is not true
      and data @> $3::jsonb and data ? 'sportsFundedAnswerIds'
      and (data ? 'sportsPendingCorrection' or data ? 'sportsCorrectionObservation'
        or (resolution is null and close_time <= now() and data ? 'sportsFinalObservation' and ${nbaFirstResolution} is null)
        or exists(select 1 from sports_resolution_notices n where n.contract_id=c.id))
      order by id limit 20`,
    [MANIFOLD_SPORTS_USER_IDS, afterId, JSON.stringify(fundedNba)]
  )
  for (const { id, pendingNotice } of rows) {
    if (!isSportsBdlEnabled()) break
    try {
      await settleNbaGame(pg, id, pendingNotice)
    } catch (error) {
      log.error('[sports-bdl-nba] settlement failed for ' + id + ': ' + error)
    }
  }
  return rows.length === 20 ? rows[rows.length - 1].id : ''
}
