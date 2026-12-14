import {
  fetchContractBetDataAndValidate,
  getRoundedLimitProb,
} from 'api/helpers/bets'
import { onCreateBets } from 'api/on-create-bet'
import { executeNewBetResult, getTakerBetsOfLegs } from 'api/place-bet'
import { ValidatedAPIParams } from 'common/api/schema'
import {
  CPMM_MULTI_2_UNPRICED_ERROR,
  cpmmMultiTradeMissesSumToOne,
  poolsAfterResults,
} from 'common/calculate-cpmm-arbitrage'
import { getNewMultiCpmmBetsInfo } from 'common/new-bet'
import { isMultiCpmm } from 'common/contract'
import * as crypto from 'crypto'
import { betsQueue } from 'shared/helpers/fn-queue'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { log } from 'shared/utils'
import { APIError, type APIHandler } from './helpers/endpoint'

export const placeMultiBet: APIHandler<'multi-bet'> = async (props, auth) => {
  const isApi = auth.creds.kind === 'key'

  return await betsQueue.enqueueFn(
    () => placeMultiBetMain(props, auth.uid, isApi),
    [auth.uid, props.contractId]
  )
}

// Note: this returns a continuation function that should be run for consistency.
export const placeMultiBetMain = async (
  body: ValidatedAPIParams<'multi-bet'>,
  uid: string,
  isApi: boolean
) => {
  const results = await runTransactionWithRetries(async (pgTrans) => {
    log(
      `Inside main transaction for ${uid} placing a bet on ${body.contractId}.`
    )

    // Locked before anything is read, as single bets lock it
    // (lockContractAndGetBetData), so trades on this market run one at a time
    // across API replicas. Adding an answer relies on it: it runs at READ
    // COMMITTED and cancels the open orders on Other, and a limit order that
    // fills nothing only inserts its bet, so without the lock it could rest
    // on Other at a price set before the split.
    await pgTrans.any(`select 1 from contracts where id = $1 for update`, [
      body.contractId,
    ])

    const {
      user,
      contract,
      creator,
      answers,
      unfilledBets,
      balanceByUserId,
      contractMetrics,
    } = await fetchContractBetDataAndValidate(
      pgTrans,
      { ...body, outcome: 'YES' },
      uid,
      isApi
    )

    if (!isMultiCpmm(contract) || !('shouldAnswersSumToOne' in contract)) {
      throw new APIError(400, 'Contract type/mechanism not supported')
    }
    if (!answers) throw new APIError(404, 'Answers not found')

    const { shouldAnswersSumToOne } = contract
    const { answerIds, limitProb, expiresAt, deterministic } = body
    if (expiresAt && expiresAt < Date.now())
      throw new APIError(403, 'Bet cannot expire in the past.')

    const betOnAnswers = answers.filter((a) => answerIds.includes(a.id))
    if (!betOnAnswers) throw new APIError(404, 'Answers not found')
    // cpmm-multi-2's basket solve fails its own verification on about 1% of
    // fuzzed baskets: where a large order rests on an answer outside the basket,
    // the cost jumps past the bet amount at the order's price, which its search
    // can't land in. It also takes 2-4x as long as cpmm-multi-1's (about 70ms at
    // 10 answers). Single-answer bets don't use it, and the site only sends
    // multi-answer bets on numeric markets, which are never cpmm-multi-2.
    if (contract.mechanism === 'cpmm-multi-2' && betOnAnswers.length > 1)
      throw new APIError(
        400,
        "Buying several answers at once isn't available on this market yet."
      )
    if ('resolution' in betOnAnswers && betOnAnswers.resolution)
      throw new APIError(403, 'Answer is resolved and cannot be bet on')
    if (shouldAnswersSumToOne && answers.length < 2)
      throw new APIError(
        403,
        'Cannot bet until at least two answers are added.'
      )

    const roundedLimitProb = getRoundedLimitProb(limitProb)

    const newBetResults = getNewMultiCpmmBetsInfo(
      contract,
      answers,
      betOnAnswers,
      'YES',
      body.amount,
      roundedLimitProb,
      unfilledBets,
      balanceByUserId,
      expiresAt
    )

    // As in multi-sell: executeNewBetResult checks single-answer trades only,
    // so check what all the results leave before writing any of them.
    if (
      contract.mechanism === 'cpmm-multi-2' &&
      shouldAnswersSumToOne &&
      cpmmMultiTradeMissesSumToOne(
        contract.answers,
        poolsAfterResults(newBetResults)
      )
    )
      throw new APIError(403, CPMM_MULTI_2_UNPRICED_ERROR)

    const results = []
    log(`Calculated new bet information for ${user.username} - auth ${uid}.`)
    const betGroupId = crypto.randomBytes(12).toString('hex')
    for (const [i, newBetResult] of newBetResults.entries()) {
      const result = await executeNewBetResult(
        pgTrans,
        newBetResult,
        contract,
        user,
        creator,
        isApi,
        contractMetrics,
        balanceByUserId,
        undefined,
        betGroupId,
        deterministic,
        i === 0,
        false,
        true,
        getTakerBetsOfLegs(newBetResults.slice(i + 1), uid)
      )
      results.push(result)
    }
    return results
  })

  log(`Main transaction finished - auth ${uid}.`)
  const contract = results[0].contract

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
      contract,
      user,
      cancelledLimitOrders,
      makers,
      updatedMakers,
      streakIncremented: results.some((r) => r.streakIncremented),
      bonusTxn: results.find((r) => r.bonusTxn)?.bonusTxn,
      reloadMetrics: true,
      updatedMetrics: [],
      userUpdates: undefined,
      contractUpdate: undefined,
      answerUpdates: undefined,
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
