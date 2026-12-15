import { isAdminId, isModId } from 'common/envs/constants'
import { getLinkChildError, getLinkParentError } from 'common/market-links'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  deleteMarketLink,
  getLinkedChildCount,
  getLinkParentCandidate,
  getMarketLinkParent,
  lockMarketLinkContracts,
  upsertMarketLink,
} from 'shared/supabase/market-links'
import { getContract } from 'shared/utils'
import {
  APIError,
  type APIHandler,
  requireSignedInSession,
} from './helpers/endpoint'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'

const isMod = (userId: string) => isModId(userId) || isAdminId(userId)

// Links a market to the market it's about, or moves it to a new one. The
// market's creator decides what it's about; mods can fix a wrong link.
export const linkMarket: APIHandler<'link-market'> =
  onlyUsersWhoCanPerformAction('updateMarket', async (props, auth) => {
    const { contractId, parentContractId, relation = 'related' } = props
    const pg = createSupabaseDirectClient()

    return pg.tx(async (tx) => {
      await lockMarketLinkContracts(tx, [contractId, parentContractId])
      const child = await getContract(tx, contractId)
      if (!child) throw new APIError(404, 'Market not found')
      if (child.creatorId !== auth.uid) {
        if (!isMod(auth.uid))
          throw new APIError(
            403,
            "Only the market's creator or a mod can link it to another market"
          )
        requireSignedInSession(auth, "link someone else's market")
      }

      const childError = getLinkChildError({
        visibility: child.visibility,
        deleted: !!child.deleted,
        childCount: await getLinkedChildCount(tx, contractId),
      })
      if (childError) throw new APIError(400, childError)

      const parent = await getLinkParentCandidate(tx, parentContractId)
      const parentError = getLinkParentError(parent, contractId)
      if (parentError) throw new APIError(400, parentError)

      await upsertMarketLink(tx, {
        childId: contractId,
        parentId: parentContractId,
        relation,
        createdBy: auth.uid,
      })
      return { success: true as const }
    })
  })

// Removes a market's link. The parent's creator can unlink too, so nobody
// can park an unrelated market under someone else's.
export const unlinkMarket: APIHandler<'unlink-market'> =
  onlyUsersWhoCanPerformAction('updateMarket', async (props, auth) => {
    const { contractId } = props
    const pg = createSupabaseDirectClient()

    const link = await getMarketLinkParent(pg, contractId)
    if (!link) return { success: true as const }

    const [child, parent] = await Promise.all([
      getContract(pg, contractId),
      getContract(pg, link.parent_contract_id),
    ])
    const isCreator =
      child?.creatorId === auth.uid || parent?.creatorId === auth.uid
    if (!isCreator) {
      if (!isMod(auth.uid))
        throw new APIError(
          403,
          "Only the market's creator, the linked market's creator or a mod can unlink it"
        )
      requireSignedInSession(auth, "unlink someone else's market")
    }

    const removed = await deleteMarketLink(
      pg,
      contractId,
      link.parent_contract_id
    )
    // Another authorized unlink already satisfied this request. A replacement
    // still conflicts: do not silently claim to have removed the new link.
    if (!removed && (await getMarketLinkParent(pg, contractId)))
      throw new APIError(
        409,
        'The link changed while unlinking. Please refresh and try again.'
      )
    return { success: true as const }
  })
