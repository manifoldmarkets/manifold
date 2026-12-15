import {
  fetchContractBetDataAndValidate,
  getUnfilledBetsAndUserBalances,
} from 'api/helpers/bets'
import { onCreateBets } from 'api/on-create-bet'
import { executeNewBetResult, getTakerBetsOfLegs } from 'api/place-bet'
import {
  cpmmMultiTradeMissesSumToOne,
  poolsAfterResults,
} from 'common/calculate-cpmm-arbitrage'
import { isSummary } from 'common/contract-metric'
import { isMultiCpmm } from 'common/contract'
import { MS_PER_DAY } from 'common/loans'
import {
  getCpmmMultiSellSharesInfo,
  getSharesByAnswerId,
} from 'common/sell-bet'
import { convertBet } from 'common/supabase/bets'
import { EPSILON, floatingGreater } from 'common/util/math'
import * as crypto from 'crypto'
import { groupBy, keyBy, mapValues, sumBy, uniq } from 'lodash'
import { betsQueue } from 'shared/helpers/fn-queue'
import { getContractMetrics } from 'shared/helpers/user-contract-metrics'
import {
  getLoanTrackingRows,
  upsertLoanTrackingQuery,
  LoanTrackingRow,
} from 'shared/helpers/user-contract-loans'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { log } from 'shared/utils'
import { APIError, type APIHandler } from './helpers/endpoint'

// A seller holds NO shares in an answer when their NO total there is this far
// from nothing or further, on either side. Closer than this is no holding: it
// is what a NO position bought and sold back in full can be left with. The
// site's usual allowance for dust (EPSILON, 1e-8).
const NO_SHARES_DUST = EPSILON
const holdsNoShares = (noTotal: number) =>
  !Number.isFinite(noTotal) || Math.abs(noTotal) >= NO_SHARES_DUST

export const multiSell: APIHandler<'multi-sell'> = async (props, auth, req) => {
  return await betsQueue.enqueueFn(
    () => multiSellMain(props, auth, req),
    [props.contractId, auth.uid]
  )
}

const multiSellMain: APIHandler<'multi-sell'> = async (props, auth) => {
  const { contractId, deterministic } = props
  const answerIds = uniq(props.answerIds)
  const { uid } = auth
  const isApi = auth.creds.kind === 'key'
  // Postgres has no such character, and fails a query that carries one.
  if ([contractId, ...answerIds].some((id) => id.includes('\u0000')))
    throw new APIError(400, 'Invalid id')

  const results = await runTransactionWithRetries(async (pgTrans) => {
    // Locked before anything is read, as bets, sells and multi-bets lock it,
    // so the position sold below is the one this transaction writes over.
    const locked = await pgTrans.any(
      `select 1 from contracts where id = $1 for update`,
      [contractId]
    )
    if (!locked.length) throw new APIError(404, 'Contract not found')

    // The checks every bet and sale passes: trading in the market's token is
    // on, the market is open and neither resolved nor deleted, and the seller
    // isn't banned from trading, deleted, or a creator who blocked themselves.
    // They also refuse an API key on a prize cash market.
    const {
      user,
      contract: market,
      answers,
    } = await fetchContractBetDataAndValidate(
      pgTrans,
      { contractId, amount: undefined, answerIds, outcome: 'NO' },
      uid,
      isApi
    )
    // With the answers as the answers table has them (all of them, on a
    // market whose answers sum to one), not the copy in the market's own row.
    const contract = { ...market, answers }
    if (!isMultiCpmm(contract) || !('shouldAnswersSumToOne' in contract))
      throw new APIError(400, 'Contract type/mechanism not supported')
    // Selling every answer at once redeems full sets at M$1 each, which is
    // only sound when the answers are constrained to sum to one. On an
    // independent market the answer probabilities can add up to less than 1,
    // so this would pay out more than the shares are worth. Sell answers on
    // independent markets one at a time via /market/:contractId/sell instead.
    if (!contract.shouldAnswersSumToOne)
      throw new APIError(
        400,
        'Multi-sell is only supported on markets whose answers sum to one. Sell each answer individually instead.'
      )

    const answersToSell = answers.filter((a) => answerIds.includes(a.id))
    if (answersToSell.length !== answerIds.length)
      throw new APIError(404, 'Answer not found')
    if (answersToSell.some((a) => a.resolution))
      throw new APIError(403, 'Answer is resolved and cannot be bet on')

    const unfilledBetsAndBalances = await Promise.all(
      answersToSell.map((answer) =>
        getUnfilledBetsAndUserBalances(pgTrans, contract, uid, answer.id)
      )
    )
    const unfilledBets = unfilledBetsAndBalances.flatMap((b) => b.unfilledBets)
    let balancesByUserId: Record<string, number> = {}
    unfilledBetsAndBalances.forEach((b) => {
      balancesByUserId = { ...balancesByUserId, ...b.balanceByUserId }
    })
    const allMyMetrics = await getContractMetrics(
      pgTrans,
      [uid],
      contractId,
      contract.answers.map((a) => a.id),
      true
    )
    const contractMetrics = [
      ...(unfilledBetsAndBalances.flatMap((b) => b.contractMetrics) ?? []),
      ...allMyMetrics,
    ]

    // The seller's bets on every answer of the market, read under the lock.
    const userBets = await pgTrans.map(
      `select * from contract_bets where user_id = $1 and contract_id = $2`,
      [uid, contractId],
      convertBet
    )
    // This sale, and the redemption that follows it, add up a trader's
    // shares in an answer whatever their outcome, which is their YES shares
    // only while they hold no NO shares. With NO shares in the count, YES
    // shares the seller didn't have were sold. So a position with NO shares
    // anywhere in the market is refused, whichever answers were chosen.
    // Whether they hold any is decided from each answer's NO total as
    // Postgres adds it up, in exact decimals. Added up here in floating
    // point, a NO position that is exactly nothing can come to a remainder
    // past the allowance for dust (200000000 + 0.2 - 200000000 - 0.2 is
    // -1.2e-8), and its holder would be refused. Those totals decide nothing
    // else.
    const noTotals = await pgTrans.map(
      `select sum(shares) as shares from contract_bets
        where user_id = $1 and contract_id = $2
          and outcome = 'NO' and answer_id is not null
        group by answer_id`,
      [uid, contractId],
      (r: { shares: number }) => Number(r.shares)
    )
    // The seller's shares in each answer as this process adds them up, bet by
    // bet. The YES sum chooses the answers to sell below, and is the sum the
    // sale then sells: Postgres's total can differ from it by dust.
    const sharesByAnswerId = getSharesByAnswerId(userBets)
    if (
      noTotals.some(holdsNoShares) ||
      Object.values(sharesByAnswerId).some(({ YES }) => !Number.isFinite(YES))
    )
      throw new APIError(
        403,
        'Selling several answers at once is only for positions that hold nothing but YES shares in this market. Sell each answer on its own instead.'
      )

    // Capture margin loan amounts before selling for loan tracking update
    const marginLoanByAnswerId = mapValues(
      keyBy(
        allMyMetrics.filter((m) => !isSummary(m)),
        'answerId'
      ),
      (m) => m.marginLoan ?? 0
    )
    const freeLoanByAnswerId = mapValues(
      keyBy(
        allMyMetrics.filter((m) => !isSummary(m)),
        'answerId'
      ),
      (m) => m.loan ?? 0
    )
    const loanAmountByAnswerId = mapValues(
      keyBy(
        allMyMetrics.filter((m) => !isSummary(m)),
        'answerId'
      ),
      // Include both free loans and margin loans
      (m) => (m.loan ?? 0) + (m.marginLoan ?? 0)
    )

    // The YES bets in each chosen answer where the seller holds YES shares:
    // those add up to what is sold there. A chosen answer where they hold
    // none is skipped.
    const idsToSell = answerIds.filter((id) =>
      floatingGreater(sharesByAnswerId[id]?.YES ?? 0, 0)
    )
    if (idsToSell.length === 0)
      throw new APIError(
        403,
        `You don't have any YES shares to sell in the answers you chose.`
      )
    if (idsToSell.some((id) => !Number.isFinite(loanAmountByAnswerId[id] ?? 0)))
      throw new APIError(
        403,
        'The loan recorded on this position is not a number, so it cannot be sold this way.'
      )
    const yesBetsByAnswerId = groupBy(
      userBets.filter(
        (bet) =>
          bet.shares !== 0 &&
          bet.outcome === 'YES' &&
          bet.answerId !== undefined &&
          idsToSell.includes(bet.answerId)
      ),
      (bet) => bet.answerId
    )
    // The sale adds these bets up for itself and sells the smallest answer's
    // sum first, so if one came to nothing it would sell nothing of any
    // answer and still write bets. They are the bets each answer was chosen
    // by, and each must come to more than nothing by that same comparison.
    if (
      idsToSell.some(
        (id) =>
          !floatingGreater(
            sumBy(yesBetsByAnswerId[id] ?? [], (bet) => bet.shares),
            0
          )
      )
    )
      throw new APIError(
        403,
        `You don't have any YES shares to sell in the answers you chose.`
      )

    const betResults = getCpmmMultiSellSharesInfo(
      contract,
      yesBetsByAnswerId,
      unfilledBets,
      balancesByUserId,
      loanAmountByAnswerId
    )
    // A cpmm-multi-2 sale this solve can't price leaves the probabilities
    // missing summing to one, as one beside an answer bought up on an
    // all-but-empty pool can. Refuse it before writing anything:
    // executeNewBetResult checks single-answer trades only.
    if (
      contract.mechanism === 'cpmm-multi-2' &&
      cpmmMultiTradeMissesSumToOne(
        contract.answers,
        poolsAfterResults(betResults)
      )
    )
      throw new APIError(
        403,
        "This sale can't be priced accurately at these odds. Try selling each answer on its own."
      )
    const results = []
    log(`Calculated new bet information for ${user.username} - auth ${uid}.`)
    const betGroupId = crypto.randomBytes(12).toString('hex')
    for (const [i, newBetResult] of betResults.entries()) {
      const result = await executeNewBetResult(
        pgTrans,
        newBetResult,
        contract,
        user,
        undefined, // creator - not needed for sells (no unique bettor bonus)
        isApi,
        contractMetrics,
        balancesByUserId,
        undefined,
        betGroupId,
        deterministic,
        false,
        false,
        true,
        getTakerBetsOfLegs(betResults.slice(i + 1), uid)
      )
      results.push(result)
    }

    // Update loan tracking for any margin loans that were repaid
    const now = Date.now()
    const answersWithMarginLoans = answersToSell.filter(
      (a) => (marginLoanByAnswerId[a.id] ?? 0) > 0
    )
    if (answersWithMarginLoans.length > 0) {
      const loanTracking = await getLoanTrackingRows(pgTrans, uid, [contractId])
      const trackingByKey = keyBy(
        loanTracking,
        (t) => `${t.contract_id}-${t.answer_id ?? ''}`
      )

      const loanTrackingUpdates: Omit<LoanTrackingRow, 'id'>[] = []

      for (const answer of answersWithMarginLoans) {
        const marginLoanBefore = marginLoanByAnswerId[answer.id] ?? 0
        if (marginLoanBefore <= 0) continue

        const totalLoanBefore =
          (freeLoanByAnswerId[answer.id] ?? 0) + marginLoanBefore

        // Find the bet result for this answer to get loan repayment
        const answerBetResult = betResults.find(
          (br) => br.newBet.answerId === answer.id
        )
        if (!answerBetResult) continue

        const loanRepayment = -(answerBetResult.newBet.loanAmount ?? 0)
        if (loanRepayment <= 0) continue

        // Calculate how much went to margin loan (proportional split)
        const marginLoanRatio =
          totalLoanBefore > 0 ? marginLoanBefore / totalLoanBefore : 0
        const marginLoanRepaid = loanRepayment * marginLoanRatio

        if (marginLoanRepaid > 0) {
          const trackingKey = `${contractId}-${answer.id}`
          const tracking = trackingByKey[trackingKey]

          // Finalize the integral up to now
          const lastUpdate = tracking?.last_loan_update_time ?? now
          const daysSinceLastUpdate = (now - lastUpdate) / MS_PER_DAY
          const finalIntegral =
            (tracking?.loan_day_integral ?? 0) +
            marginLoanBefore * daysSinceLastUpdate

          // Reduce integral proportionally based on repayment
          const repaymentRatio = Math.min(
            1,
            marginLoanRepaid / marginLoanBefore
          )
          const newIntegral = finalIntegral * (1 - repaymentRatio)

          loanTrackingUpdates.push({
            user_id: uid,
            contract_id: contractId,
            answer_id: answer.id,
            loan_day_integral: Math.max(0, newIntegral),
            last_loan_update_time: now,
          })
        }
      }

      if (loanTrackingUpdates.length > 0) {
        await pgTrans.none(upsertLoanTrackingQuery(loanTrackingUpdates))
        log(
          `Updated loan tracking for ${uid} on ${contractId} for ${loanTrackingUpdates.length} answers`
        )
      }
    }

    return results
  })

  log(`Main transaction finished - auth ${uid}.`)

  const continuation = async () => {
    const fullBets = results.flatMap((result) => result.fullBets)
    const updatedMakers = results.flatMap((result) => result.updatedMakers)
    const cancelledLimitOrders = results.flatMap(
      (result) => result.cancelledLimitOrders
    )
    const makers = results.flatMap((result) => result.makers ?? [])
    const user = results[0].user
    await onCreateBets({
      fullBets,
      contract: results[0].contract,
      user,
      cancelledLimitOrders,
      makers,
      streakIncremented: results.some((b) => b.streakIncremented),
      bonusTxn: results.find((r) => r.bonusTxn)?.bonusTxn,
      reloadMetrics: true,
      updatedMetrics: [],
      userUpdates: undefined,
      contractUpdate: undefined,
      answerUpdates: undefined,
      updatedMakers,
    })
  }

  return {
    result: results.map((result) => ({
      ...result.newBet,
      betId: result.betId,
      betGroupId: result.betGroupId,
    })),
    continue: continuation,
  }
}
