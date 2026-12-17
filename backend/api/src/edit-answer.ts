import { MAX_ANSWER_LENGTH } from 'common/answer'
import { isUserBanned } from 'common/ban-utils'
import { isMultiCpmm } from 'common/contract'
import { isAdminId, isModId } from 'common/envs/constants'
import { removeUndefinedProps } from 'common/util/object'
import { HOUR_MS } from 'common/util/time'
import { recordContractEdit } from 'shared/record-contract-edit'
import { getAnswer, updateAnswer } from 'shared/supabase/answers'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getContract, getUser } from 'shared/utils'
import { z } from 'zod'
import {
  APIError,
  authEndpoint,
  requireSignedInSession,
  validate,
} from './helpers/endpoint'
import { getActiveUserBans } from './helpers/rate-limit'

const bodySchema = z
  .object({
    contractId: z.string().max(MAX_ANSWER_LENGTH),
    answerId: z.string().max(MAX_ANSWER_LENGTH),
    text: z.string().min(1).max(MAX_ANSWER_LENGTH).optional(),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
  })
  .strict()

export const editanswercpmm = authEndpoint(async (req, auth) => {
  const { contractId, answerId, text, color } = validate(bodySchema, req.body)

  const pg = createSupabaseDirectClient()

  // Check for bans
  const user = await getUser(auth.uid)
  if (!user) throw new APIError(404, 'User not found')
  if (user.userDeleted) throw new APIError(403, 'Your account has been deleted')
  const userBans = await getActiveUserBans(auth.uid)
  if (isUserBanned(userBans, 'marketControl') || user.isBannedFromPosting)
    throw new APIError(403, 'You are banned from editing answers')
  const contract = await getContract(pg, contractId)
  if (!contract) throw new APIError(404, 'Contract not found')

  if (!isMultiCpmm(contract))
    throw new APIError(403, 'Requires a cpmm multiple choice contract')

  // Staff overrides need a signed-in session: with an API key, admins and
  // mods edit answers as any user would.
  const isModOrAdmin =
    auth.creds.kind === 'jwt' && (isAdminId(auth.uid) || isModId(auth.uid))

  const { closeTime } = contract
  if (closeTime && Date.now() > closeTime && !isModOrAdmin)
    throw new APIError(403, 'Cannot edit answer after market closes')

  const answer = await getAnswer(pg, answerId)
  // Permission is checked against contractId, so the answer must be on it:
  // otherwise owning any market would let you rename another market's answers.
  if (!answer || answer.contractId !== contractId)
    throw new APIError(404, 'Answer not found')

  if (answer.resolution && !isModOrAdmin)
    throw new APIError(403, 'Cannot edit answer that is already resolved')

  if (
    answer.userId === auth.uid &&
    answer.userId !== contract.creatorId &&
    !isModOrAdmin &&
    answer.createdTime < Date.now() - HOUR_MS
  )
    throw new APIError(
      403,
      'Answerer can only edit answer within 1 hour of creation'
    )

  if (
    answer.userId !== auth.uid &&
    contract.creatorId !== auth.uid &&
    !isModOrAdmin
  )
    throw new APIError(403, 'Contract owner, mod, or answer owner required')

  // Where only the creator adds answers, an admin's or mod's answer is there
  // by a staff override (create-answer-cpmm.ts). Renaming it within the hour
  // is part of that override, so it takes a session as adding it did.
  if (
    (isAdminId(auth.uid) || isModId(auth.uid)) &&
    answer.userId === auth.uid &&
    contract.creatorId !== auth.uid &&
    contract.addAnswersMode !== 'ANYONE'
  )
    requireSignedInSession(auth, "edit an answer on someone else's market")

  const update = removeUndefinedProps({ text, color })
  await updateAnswer(pg, answerId, update)

  await recordContractEdit(contract, auth.uid, ['answers'])

  return { status: 'success' }
})
