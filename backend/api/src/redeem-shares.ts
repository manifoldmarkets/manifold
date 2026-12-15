import { groupBy, mapValues, min, orderBy, sum, sumBy } from 'lodash'

import {
  getBinaryRedeemableAmountFromContractMetric,
  getRedemptionBets,
} from 'common/redeem'
import { floatingEqual } from 'common/util/math'

import { APIError } from 'common/api/utils'
import { log } from 'shared/utils'
import { getNewSellBetInfo } from 'common/sell-bet'
import * as crypto from 'crypto'
import { getSellAllRedemptionPreliminaryBets } from 'common/calculate-cpmm-arbitrage'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { convertBet } from 'common/supabase/bets'
import { Bet, getNewBetId } from 'common/bet'
import { Contract } from 'common/contract'
import { MarginalBet } from 'common/calculate-metrics'
import { ContractMetric, isSummary } from 'common/contract-metric'
import { bulkUpdateUserMetricsWithNewBetsOnly } from 'shared/helpers/user-contract-metrics'
export const redeemShares = async (
  pgTrans: SupabaseDirectClient,
  userIds: string[],
  contract: Contract,
  newBets: MarginalBet[],
  contractMetrics: ContractMetric[],
  // Other bets of this request that are not stored yet. When the makers are
  // redeemed, the taker's bets. When the taker is, what was just redeemed for
  // the makers and what was just filled of their orders. For both, the
  // taker's bets in the legs of the request still to be written (a multi-sell
  // or multi-bet writes one answer's leg at a time). Only a numeric market's
  // redemption reads them.
  otherPendingBets: MarginalBet[] = []
) => {
  const betsToInsert: Bet[] = []
  const balanceUpdates: {
    id: string
    balance?: number
    cashBalance?: number
  }[] = []

  if (!userIds.length)
    return {
      betsToInsert,
      updatedMetrics: contractMetrics,
      balanceUpdates,
    }

  const bets =
    contract.outcomeType === 'NUMBER'
      ? await pgTrans.map(
          `select * from contract_bets where contract_id = $1 and user_id = any($2);`,
          [contract.id, userIds],
          convertBet
        )
      : []

  for (const userId of userIds) {
    // This should work for any sum-to-one cpmm-multi contract, as well
    if (contract.outcomeType === 'NUMBER') {
      const myMetrics = contractMetrics.filter((m) => m.userId === userId)
      const userNonRedemptionBetsByAnswer = groupBy(
        bets.filter((bet) => bet.shares !== 0 && bet.userId === userId),
        (bet) => bet.answerId
      )
      log(
        `Loaded ${bets.length} bets for user ${userId} on contract ${contract.id} to redeem shares`
      )

      const answersToSharesIn = mapValues(
        userNonRedemptionBetsByAnswer,
        (bets) => sumBy(bets, (b) => b.shares)
      )
      const allShares = Object.values(answersToSharesIn)
      // The complete sets in the stored bets are the ceiling for this call.
      // But the bets of the request under way are not all stored yet, and it
      // may be selling out of those very sets, or have had them redeemed
      // already for this trader as a maker: redeeming the stored number as
      // well as writing a sale paid for the same shares twice and left a
      // negative position. A redemption sells one YES share in every bucket
      // per set, so it is also capped at the YES shares held in the scarcest
      // bucket once the request's bets still to be written are counted. Only
      // YES shares count there: a pending NO fill backs no YES sale. This
      // bounds the position the request leaves, not what the same request
      // redeemed in earlier legs: over the legs of a multi-bet more can be
      // redeemed than main did, all of it held.
      const setsInStoredBets = min(allShares) ?? 0
      const pendingYesBets = [...newBets, ...otherPendingBets].filter(
        (bet) => bet.userId === userId && bet.outcome === 'YES'
      )
      const setsAfterThisTrade = Math.min(
        ...contract.answers.map(
          (answer) =>
            sumBy(userNonRedemptionBetsByAnswer[answer.id], (bet) =>
              bet.outcome === 'YES' ? bet.shares : 0
            ) +
            sumBy(
              pendingYesBets.filter((bet) => bet.answerId === answer.id),
              (bet) => bet.shares
            )
        )
      )
      const minShares = Math.min(
        setsInStoredBets,
        Number.isFinite(setsAfterThisTrade)
          ? Math.max(setsAfterThisTrade, 0)
          : 0
      )
      if (minShares > 0 && allShares.length === contract.answers.length) {
        const loanAmountByAnswerId = mapValues(
          groupBy(
            myMetrics.filter((m) => !isSummary(m)),
            'answerId'
          ),
          // Include both free loans and margin loans
          (metrics) =>
            sumBy(metrics, (m) => (m.loan ?? 0) + (m.marginLoan ?? 0))
        )

        const saleBets = getSellAllRedemptionPreliminaryBets(
          contract.answers,
          minShares,
          contract.collectedFees,
          Date.now()
        )

        const now = Date.now()
        const sellBetCandidates = saleBets.map((b) =>
          getNewSellBetInfo(
            b,
            now,
            contract.answers,
            contract,
            loanAmountByAnswerId
          )
        )

        const saleValue = -sumBy(sellBetCandidates, (r) => r.bet.amount)
        const loanPaid = sum(Object.values(loanAmountByAnswerId))
        const incrementAmount = saleValue - loanPaid

        if (incrementAmount !== 0) {
          balanceUpdates.push({
            id: userId,
            [contract.token === 'CASH' ? 'cashBalance' : 'balance']:
              incrementAmount,
          })
        }

        const betGroupId = crypto.randomBytes(12).toString('hex')
        betsToInsert.push(
          ...sellBetCandidates.map((b) => ({
            id: getNewBetId(),
            userId,
            ...b.newBet,
            betGroupId,
            isAutoRedemption: true,
          }))
        )

        log('cpmm-multi-1 redeemed', {
          shares: minShares,
          totalAmount: saleValue,
        })
      }
    } else {
      let totalAmountRedeemed = 0
      for (const metric of contractMetrics.filter((m) => m.userId === userId)) {
        const newUsersBets = newBets.filter(
          (b) => b.answerId == metric.answerId && b.userId === userId
        )
        if (!newUsersBets.length) continue

        const { shares, loanPayment, netAmount } =
          getBinaryRedeemableAmountFromContractMetric(metric)
        if (floatingEqual(shares, 0)) {
          continue
        }
        if (!isFinite(netAmount)) {
          throw new APIError(
            500,
            'Invalid redemption amount, no clue what happened here.'
          )
        }
        totalAmountRedeemed += netAmount
        const answerId = metric.answerId ?? undefined
        const lastProb = orderBy(newUsersBets, 'createdTime', 'desc')[0]
          .probAfter
        betsToInsert.push(
          ...getRedemptionBets(
            contract,
            shares,
            loanPayment,
            lastProb,
            answerId,
            userId
          )
        )
        log('redeeming', {
          shares,
          netAmount,
          answerId,
          userId,
        })
      }

      if (totalAmountRedeemed !== 0) {
        balanceUpdates.push({
          id: userId,
          [contract.token === 'CASH' ? 'cashBalance' : 'balance']:
            totalAmountRedeemed,
        })
      }
    }
  }
  const updatedMetrics = await bulkUpdateUserMetricsWithNewBetsOnly(
    pgTrans,
    betsToInsert,
    contractMetrics,
    false
  )
  return {
    updatedMetrics,
    balanceUpdates,
    betsToInsert,
  }
}
