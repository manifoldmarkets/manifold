import { getPerpEffectiveTakerFeeBps } from 'common/perps/fees'
import { getPerpConfig, getPerpConfigRevision } from 'common/perps/management'
import { setPerpConfig } from 'shared/perps/manage-config'
import { log, revalidateContractStaticProps } from 'shared/utils'
import { broadcastUpdatedContract } from 'shared/websockets/helpers'
import { ENV } from 'common/envs/constants'
import { getMnxCreatorId } from 'shared/perps/creator-accounts'
import { APIHandler, requireSignedInSession } from './helpers/endpoint'

export const updatePerpConfig: APIHandler<'update-perp-config'> = async (
  body,
  auth
) => {
  // Admins manage every perp: an admin power, so a signed-in session only.
  // The MNX account managing its own markets may use its key.
  if (auth.uid !== getMnxCreatorId(ENV))
    requireSignedInSession(auth, 'change perp settings')
  const updated = await setPerpConfig(body, auth.uid)
  const config = {
    ...getPerpConfig(updated),
    perpConfigRevision: getPerpConfigRevision(updated),
  }
  log(`perp manager ${auth.uid} updated ${updated.slug}`, config)
  broadcastUpdatedContract(updated.visibility, {
    id: updated.id,
    ...config,
    fundingBasisTime: updated.fundingBasisTime,
    fundingBasisChanges: updated.fundingBasisChanges,
    openUnitsLong: updated.openUnitsLong,
    openUnitsShort: updated.openUnitsShort,
    lastUpdatedTime: updated.lastUpdatedTime,
  })
  return {
    result: {
      success: true as const,
      ...config,
      takerFeeApiBps: updated.takerFeeApiBps ?? null,
      effectiveTakerFeeApiBps: getPerpEffectiveTakerFeeBps(updated, true),
    },
    continue: async () => {
      await revalidateContractStaticProps(updated)
    },
  }
}
