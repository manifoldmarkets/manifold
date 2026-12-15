import { addManagedPerpSubsidy } from 'shared/perps/manage-subsidy'
import { log } from 'shared/utils'
import { broadcastUpdatedContract } from 'shared/websockets/helpers'
import { ENV } from 'common/envs/constants'
import { getMnxCreatorId } from 'shared/perps/creator-accounts'
import { APIHandler, requireSignedInSession } from './helpers/endpoint'

// Funding and authorization are checked together under the engine's contract lock.
export const addPerpSubsidy: APIHandler<'add-perp-subsidy'> = async (
  body,
  auth
) => {
  const { contractId, side, amount } = body
  // Admins manage every perp and can spend the MNX account's mana: an admin
  // power, so a signed-in session only. The MNX account funding its own
  // markets may use its key.
  if (auth.uid !== getMnxCreatorId(ENV))
    requireSignedInSession(auth, 'add perp backing')

  const { contract, poolLong, poolShort, replayed, funderId } =
    await addManagedPerpSubsidy(body, auth.uid)
  if (!replayed)
    log(
      `perp manager ${auth.uid} added M$${
        amount * (side === 'both' ? 2 : 1)
      } from ${funderId} to ${side} pools on ${
        contract.slug
      }: L=${poolLong} S=${poolShort}`
    )
  broadcastUpdatedContract(contract.visibility, {
    id: contractId,
    poolLong,
    poolShort,
  })

  return { success: true as const, poolLong, poolShort }
}
