import { canSendMana } from 'common/can-send-mana'
import { isAdminId } from 'common/envs/constants'
import { buildArray } from 'common/util/array'
import * as crypto from 'crypto'
import { createManaPaymentNotification } from 'shared/create-notification'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getPost, incrementPostTippedAmount } from 'shared/supabase/posts'
import {
  broadcastUserUpdates,
  bulkIncrementBalancesQuery,
  UserUpdate,
} from 'shared/supabase/users'
import { insertTxns } from 'shared/txn/run-txn'
import { getUser, getUsers, log } from 'shared/utils'
import {
  APIError,
  type APIHandler,
  type AuthedUser,
  requireSignedInSession,
} from './helpers/endpoint'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'
import { UserBan } from 'common/user'

import { BURN_MANA_USER_ID } from 'common/economy'
import { betsQueue } from 'shared/helpers/fn-queue'
import { revalidatePost } from './create-post-comment'
const IS_PAUSED = false

export function checkManagramPermissions(
  auth: AuthedUser,
  amount: number,
  token: 'M$' | 'CASH',
  paused: boolean
) {
  if (!paused && amount >= 10 && token !== 'CASH') return

  if (!isAdminId(auth.uid)) {
    if (paused) throw new APIError(403, 'Managrams are paused')
    if (amount < 10)
      throw new APIError(403, 'Only admins can send less than 10 mana')
    throw new APIError(403, 'You cannot send cash.')
  }
  // Negative amounts debit the recipients.
  requireSignedInSession(auth, 'send this managram')
}

export const managram: APIHandler<'managram'> = onlyUsersWhoCanPerformAction(
  'managram',
  async (props, auth) => {
    const {
      amount,
      toIds,
      message,
      token,
      groupId: passedGroupId,
      postId,
    } = props
    const fromId = auth.uid

    checkManagramPermissions(auth, amount, token, IS_PAUSED)
    if (toIds.includes(fromId)) {
      throw new APIError(400, 'Cannot send mana to yourself.')
    }

    if (toIds.length <= 0) {
      throw new APIError(400, 'Destination users not found.')
    }

    const pg = createSupabaseDirectClient()
    let tippedPost = null

    const fromUser = await betsQueue.enqueueFn(async () => {
      // The sender's balance is read below without a row lock, so under
      // READ COMMITTED the check-then-debit can pass for two concurrent
      // sends. We re-check the sender's balance from the debit's RETURNING
      // and abort if it went negative, which rolls the transaction back.
      return await pg.tx(async (tx) => {
        const fromUser = await getUser(fromId, tx)
        if (!fromUser) {
          throw new APIError(401, `User ${fromId} not found`)
        }

        // Fetch bans for canSendMana check (handles other validations beyond bans)
        const fromUserBans = await tx.manyOrNone<UserBan>(
          `SELECT * FROM user_bans WHERE user_id = $1 AND ended_at IS NULL AND (end_time IS NULL OR end_time > now())`,
          [fromId]
        )

        const { canSend, message: errorMessage } = canSendMana(
          fromUser,
          fromUserBans
        )
        if (!canSend) {
          throw new APIError(403, errorMessage)
        }

        const total = amount * toIds.length
        const balanceField = token === 'M$' ? 'balance' : 'cashBalance'
        const depositsField =
          token === 'M$' ? 'totalDeposits' : 'totalCashDeposits'
        const balance = fromUser[balanceField]
        if (balance < total) {
          throw new APIError(
            403,
            `Insufficient balance: ${fromUser.name} needed ${
              amount * toIds.length
            } but only had ${balance} `
          )
        }

        const toUsers = await getUsers(toIds, tx)
        if (toUsers.length !== toIds.length) {
          throw new APIError(404, 'Some destination users not found.')
        }
        if (postId) {
          if (token !== 'M$') {
            throw new APIError(400, 'Post tips must use mana.')
          }
          if (toIds.length !== 1) {
            throw new APIError(
              400,
              'Post tips must have exactly one recipient.'
            )
          }
          const post = await getPost(tx, postId)
          if (!post) {
            throw new APIError(404, 'Post not found.')
          }
          if (post.creatorId !== toIds[0]) {
            throw new APIError(
              400,
              'Post tip recipient must match the post creator.'
            )
          }
        }
        if (
          token === 'CASH' &&
          toUsers.some((toUser) => !toUser.sweepstakesVerified)
        ) {
          throw new APIError(
            403,
            'All destination users must be sweepstakes verified.'
          )
        }

        const balanceUpdates = await tx.many<UserUpdate>(
          bulkIncrementBalancesQuery(
            buildArray(
              {
                id: fromId,
                [balanceField]: -total,
                [depositsField]: -total,
              },
              toIds
                .filter((id) => id !== BURN_MANA_USER_ID)
                .map((toId) => ({
                  id: toId,
                  [balanceField]: amount,
                  [depositsField]: amount,
                }))
            )
          )
        )

        // The relative debit above waits on any concurrent debit's row lock
        // and sees its result, so re-checking the sender's post-debit balance
        // here catches an overdraw that the pre-read check could not.
        const balanceColumn = token === 'M$' ? 'balance' : 'cash_balance'
        const fromResult = balanceUpdates.find((u) => u.id === fromId)
        if (fromResult && Number(fromResult[balanceColumn]) < 0) {
          throw new APIError(
            403,
            `Insufficient balance: ${fromUser.name} needed ${total} but only had ${balance}`
          )
        }

        broadcastUserUpdates(balanceUpdates)

        const groupId = passedGroupId ? passedGroupId : crypto.randomUUID()

        const txns = toIds.map(
          (toId) =>
            ({
              fromId: auth.uid,
              fromType: 'USER',
              toId,
              toType: 'USER',
              amount,
              token,
              category: 'MANA_PAYMENT',
              data: {
                message,
                groupId,
                postId,
                visibility: 'public',
              },
              description: message || 'Mana payment',
            } as const)
        )
        await insertTxns(tx, txns)

        if (postId) {
          tippedPost = await incrementPostTippedAmount(
            tx,
            postId,
            toIds[0],
            amount
          )
          if (!tippedPost) {
            throw new APIError(404, 'Post not found.')
          }
        }

        return fromUser
      })
    }, [fromId, ...toIds])

    // The mana has moved. An error from here on would tell the sender that the
    // send failed, and trying again would send it twice.
    await Promise.all(
      toIds.map((toId) =>
        createManaPaymentNotification(
          fromUser,
          toId,
          amount,
          message,
          token
        ).catch((error) =>
          log.error('Failed to notify about a mana payment', { toId, error })
        )
      )
    )

    if (tippedPost) {
      await revalidatePost(tippedPost)
    }
  }
)
