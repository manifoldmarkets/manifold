import { getPerpOpenUnits } from 'common/perps/amm'
import {
  getFundingBasisChanges,
  getPerpFundingBasis,
} from 'common/perps/funding'
import {
  getPerpConfig,
  getPerpConfigRevision,
  PerpConfigPatch,
} from 'common/perps/management'
import { PerpContract } from 'common/contract'
import { convertContract } from 'common/supabase/contracts'
import { removeUndefinedProps } from 'common/util/object'
import { getMinTradingMarkAgeMs, getOracleFeed } from 'shared/oracle-feeds'
import { requirePerpManager } from 'shared/perps/management-auth'
import {
  advisoryLockQuery,
  mergeContractDataQuery,
  rowToPosition,
  selectPositionsForUpdateQuery,
} from 'shared/perps/queries'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { getContract } from 'shared/utils'
import { APIError } from 'common/api/utils'
import type { ValidatedAPIParams } from 'common/api/schema'

// Config edits serialize with trades, funding, and settlement. Fees apply to
// subsequent opens/adds. The next funding event uses the basis and cap in
// effect when it runs, including for positions opened before the change.
// Lower leverage caps grandfather existing positions. The leverage cap is
// Manifold's own setting: on an MNX feed it may exceed the leverage MNX
// offers, so changing it never consults the provider. Freshness gates affect
// closes too, and may never go below the provider's cadence floor.
export const setPerpConfig = async (
  body: ValidatedAPIParams<'update-perp-config'>,
  userId: string
): Promise<PerpContract> => {
  const {
    contractId,
    expectedConfig,
    expectedConfigRevision,
    expectedManagerId,
    ...fields
  } = body
  if (expectedManagerId !== undefined && expectedManagerId !== userId)
    throw new APIError(
      409,
      'The signed-in account changed. Sign back in before retrying.'
    )
  const patch = removeUndefinedProps(fields)
  const keys = Object.keys(patch) as (keyof PerpConfigPatch)[]
  const pg = createSupabaseDirectClient()
  await requirePerpManager(pg, userId)
  const before = await getContract(pg, contractId)
  if (!before) throw new APIError(404, `Contract ${contractId} not found`)
  if (before.mechanism !== 'perp')
    throw new APIError(400, 'Only perp markets have a perp risk config')
  await requirePerpManager(pg, userId, before)

  const updated = await runTransactionWithRetries(async (tx) => {
    await tx.one(advisoryLockQuery(contractId))
    const contract = await tx.oneOrNone(
      'select * from contracts where id = $1 for update',
      [contractId],
      convertContract
    )
    if (!contract) throw new APIError(404, `Contract ${contractId} not found`)
    if (contract.mechanism !== 'perp')
      throw new APIError(400, 'Only perp markets have a perp risk config')
    await requirePerpManager(tx, userId, contract)
    if (contract.isResolved)
      throw new APIError(403, 'Cannot update a resolved market')
    // A replay of an already-applied patch is successful, without a second
    // edit. Compare the stored fields, not the defaults they resolve to: an
    // explicit default must still be stamped onto an unset or out-of-range
    // field, or the market keeps failing closed (or follows a later default
    // change) while the dashboard reports success.
    if (keys.every((key) => patch[key] === contract[key])) return contract
    // Values can match the preview again after a later edit and revert.
    const revision = getPerpConfigRevision(contract)
    const current = getPerpConfig(contract)
    if (
      (expectedConfigRevision !== undefined &&
        expectedConfigRevision !== revision) ||
      Object.entries(expectedConfig ?? {}).some(
        ([key, value]) =>
          value !== undefined && current[key as keyof typeof current] !== value
      )
    )
      throw new APIError(
        409,
        'Market rules changed since this preview. Refresh and review again.'
      )
    const changingBasis =
      patch.fundingBasis !== undefined &&
      patch.fundingBasis !== getPerpFundingBasis(contract)
    if (changingBasis && patch.maxFundingRate === undefined)
      throw new APIError(
        400,
        'Changing how funding is charged needs a new funding cap in the same change.'
      )
    if (patch.maxOraclePriceAgeMs !== undefined) {
      const feed = getOracleFeed(contract.oracleFeedId)
      if (!feed) throw new APIError(400, 'Unknown oracle feed')
      const min = getMinTradingMarkAgeMs(feed)
      if (patch.maxOraclePriceAgeMs < min)
        throw new APIError(
          400,
          `Oracle age must be at least ${min / 1000} seconds for this feed.`
        )
    }
    const now = Date.now()
    const changes: Partial<PerpContract> = {
      ...patch,
      perpConfigRevision: revision + 1,
      lastUpdatedTime: now,
    }
    if (changingBasis && patch.fundingBasis !== undefined) {
      changes.fundingBasisTime = now
      changes.fundingBasisChanges = [
        ...getFundingBasisChanges(contract),
        { time: now, basis: patch.fundingBasis },
      ]
      if (patch.fundingBasis === 'notional') {
        const rows = await tx.any(selectPositionsForUpdateQuery(contractId))
        const units = getPerpOpenUnits(rows.map(rowToPosition))
        changes.openUnitsLong = units.long
        changes.openUnitsShort = units.short
      }
    }
    await tx.one(mergeContractDataQuery(contractId, changes))
    // Audit is committed with the edit, so a post-response failure cannot lose it.
    await tx.none(
      `insert into contract_edits (contract_id, editor_id, data, updated_keys)
       values ($1, $2, $3, $4)`,
      [contractId, userId, contract, keys]
    )
    return { ...contract, ...changes } as PerpContract
  }, 8)

  return updated
}
