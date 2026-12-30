import { Bet } from 'common/bet'
import {
  getInitialAnswerProbability,
  getInitialProbability,
} from 'common/calculate'
import { binAvg, maxMinBin, serializeMultiPoints } from 'common/chart'
import {
  Contract,
  ContractParams,
  isMultiCpmm,
  MultiContract,
} from 'common/contract'
import { getContractOGProps } from 'common/contract-seo'
import { getChartAnnotations } from 'common/supabase/chart-annotations'
import {
  getPinnedComments,
  getRecentTopLevelCommentsAndReplies,
} from 'common/supabase/comments'
import {
  getContractMetricsCount,
  getTopContractMetrics,
} from 'common/supabase/contract-metrics'
import { getTopicsOnContract } from 'common/supabase/groups'
import { getPerpPositionCount, getPerpTradeCount } from 'common/supabase/perps'
import { SupabaseClient } from 'common/supabase/utils'
import { buildArray } from 'common/util/array'
import { removeUndefinedProps } from 'common/util/object'
import { pointsToBase64, pointsToBase64Float32 } from 'common/util/og'
import { groupBy, mapValues, omit, orderBy, sortBy } from 'lodash'
import { getNumContractComments } from 'web/lib/supabase/comments'
import {
  ANSWERS_TO_HIDE_GRAPH,
  getDefaultSort,
  getSortedAnswers,
  sortAnswers,
} from './answer'
import { BET_COUNT_TIMEOUT_MS, resolveWithin } from './bet-count'
import { getBetPointsAndLatestBetTime, getTotalBetCount } from './bets'
import { MarketContract } from './contract'
import { getDashboardsToDisplayOnContract } from './supabase/dashboards'
import { unauthedApi } from './util/api'

// How long a page build waits for a part the page can do without. The API gives a
// statement 60 seconds, which is about all the time a page build has.
export const OPTIONAL_PART_TIMEOUT_MS = 30_000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const retryUnAuthedApi = async <T>(
  contractSlug: string,
  endpoint: string,
  fetchValue: () => Promise<T>,
  maxRetries = 2
) => {
  let lastError: unknown

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fetchValue()
    } catch (error) {
      lastError = error
      console.error(
        `Error fetching ${endpoint} for contract params (attempt ${
          attempt + 1
        }/${maxRetries + 1}):`,
        contractSlug,
        error
      )
      if (attempt < maxRetries) {
        // Brief backoff to absorb transient upstream hiccups.
        await sleep(200 * (attempt + 1))
      }
    }
  }

  throw lastError
}

export async function getContractParams(
  contract: Contract,
  db: SupabaseClient,
  options?: {
    // Leave out the chart points, the comment count or the holder count if they
    // can't be read, and set isMissingParts. Otherwise a failed read is thrown.
    allowMissingParts?: boolean
  }
): Promise<Omit<ContractParams, 'cash'>> {
  const contractSlug = contract.slug
  let isMissingParts = false
  const orWithout = async <T, U>(
    part: string,
    read: Promise<T>,
    without: U
  ) => {
    if (!options?.allowMissingParts) return await read
    try {
      const value = await resolveWithin(read, OPTIONAL_PART_TIMEOUT_MS)
      if (value !== undefined) return value
      console.error(
        `Timed out reading ${part} for contract params:`,
        contractSlug
      )
    } catch (error) {
      console.error(
        `Error reading ${part} for contract params:`,
        contractSlug,
        error
      )
    }
    isMissingParts = true
    return without
  }
  const isCpmm1 = contract.mechanism === 'cpmm-1'
  const hasMechanism = contract.mechanism !== 'none'
  const isMulti = isMultiCpmm(contract)
  const isNumber = contract.outcomeType === 'NUMBER'
  const isPerp = contract.mechanism === 'perp'
  const numberContractBetCount = async () =>
    retryUnAuthedApi(contractSlug, 'unique-bet-group-count', async () =>
      unauthedApi('unique-bet-group-count', {
        contractId: contract.id,
      }).then((res) => res.count)
    )
  // The API timeout can take the whole page build budget. Try the count
  // once and build without it if it fails or takes more than 20 seconds.
  const betCount = () =>
    resolveWithin(getTotalBetCount(contract.id), BET_COUNT_TIMEOUT_MS).catch(
      () => undefined
    )
  const includeRedemptions =
    isMultiCpmm(contract) && contract.shouldAnswersSumToOne
  const [
    countedBets,
    lastBetArray,
    betPoints,
    comments,
    pinnedComments,
    countedComments,
    topContractMetrics,
    totalPositions,
    relatedContracts,
    chartAnnotations,
    topics,
    dashboards,
  ] = await Promise.all([
    hasMechanism
      ? isNumber
        ? numberContractBetCount()
        : isPerp
        ? // Perp trades live in contract_perp_events, not contract_bets, so
          // the regular count is always 0 for them.
          getPerpTradeCount(contract.id, db)
        : betCount()
      : 0,
    hasMechanism
      ? retryUnAuthedApi(contractSlug, 'bets', () =>
          unauthedApi('bets', {
            contractId: contract.id,
            limit: 1,
            order: 'desc',
            filterRedemptions: true,
          })
        )
      : ([] as Bet[]),
    hasMechanism && !shouldHideGraph(contract)
      ? orWithout(
          'chart points',
          getBetPointsAndLatestBetTime(contract as MarketContract, {
            filterRedemptions: !includeRedemptions,
            includeZeroShareRedemptions: includeRedemptions,
            beforeTime: (contract.lastBetTime ?? contract.createdTime) + 1,
            afterTime: contract.createdTime,
          }),
          undefined
        )
      : { points: [], latestBetTime: undefined },
    getRecentTopLevelCommentsAndReplies(db, contract.id, 25),
    getPinnedComments(db, contract.id),
    orWithout('comment count', getNumContractComments(contract.id), undefined),
    contract.resolution ? getTopContractMetrics(contract.id, 10, db) : [],
    isCpmm1 || isMulti
      ? orWithout('holder count', getContractMetricsCount(contract.id, db), 0)
      : isPerp
      ? getPerpPositionCount(contract.id, db)
      : 0,
    retryUnAuthedApi(contractSlug, 'get-related-markets', () =>
      unauthedApi('get-related-markets', {
        contractId: contract.id,
        limit: 10,
        question: contract.question,
        uniqueBettorCount: contract.uniqueBettorCount,
      })
    ),
    getChartAnnotations(contract.id, db),
    getTopicsOnContract(contract.id, db),
    getDashboardsToDisplayOnContract(contract.slug, contract.creatorId, db),
  ])

  // TODO: getMultiBetPoints breaks NUMBER market time series charts and I think MULTI_NUMERIC as well when they get enough bets
  const allBetPoints = betPoints?.points ?? []
  const multiPoints = isMulti ? getMultiBetPoints(allBetPoints, contract) : {}
  const multiPointsString = mapValues(multiPoints, (v) => pointsToBase64(v))

  const ogPoints = isMulti ? [] : binAvg(allBetPoints)
  const serializedPoints = ogPoints.map((p) => [p.x, p.y] as const)
  const pointsString = pointsToBase64(serializedPoints)
  // The social image doesn't need full precision, and its URL should stay short
  const ogPointsString = pointsToBase64Float32(serializedPoints)
  // Built before answers are truncated below so big markets rank all of them
  const ogCardProps = removeUndefinedProps({
    ...getContractOGProps(contract),
    points: ogPointsString,
  })

  // Counted before the truncation below. The page loads the rest with the live
  // contract, and until then knows from the count that it doesn't hold them all
  const totalAnswers =
    'answers' in contract ? contract.answers.length : undefined
  if (contract.outcomeType === 'MULTIPLE_CHOICE' && isMultiCpmm(contract)) {
    contract.answers = sortAnswers(contract, contract.answers)
      .slice(0, 20)
      .map((a) => omit(a, ['textFts', 'fsUpdatedTime']) as any)
  }

  const lastBet: Bet | undefined = lastBetArray[0]
  const lastBetTime = lastBet?.createdTime
  // Without a count, the latest trade still says whether there is any, which
  // is what decides if the page shows its Trades and Holders tabs.
  const totalBetsUnknown = countedBets === undefined ? true : undefined
  const totalBets = countedBets ?? (lastBet ? 1 : 0)
  // Without a count, start from the comments the page has. The comments tab
  // raises the number when it has loaded them all.
  const totalComments = countedComments ?? comments.length
  return removeUndefinedProps({
    outcomeType: contract.outcomeType,
    contract,
    lastBetTime,
    pointsString,
    ogCardProps,
    multiPointsString,
    // What the points are known to hold: the response they were made from can
    // be older than the contract above.
    pointsLatestBetTime: betPoints?.latestBetTime,
    comments,
    totalComments,
    totalPositions,
    totalBets,
    totalBetsUnknown,
    isMissingParts: isMissingParts ? true : undefined,
    isMissingPoints: betPoints ? undefined : true,
    totalAnswers,
    topContractMetrics,
    relatedContracts: relatedContracts.marketsFromEmbeddings as Contract[],
    chartAnnotations,
    pinnedComments,
    topics: orderBy(
      topics,
      (t) => t.importanceScore + (t.privacyStatus === 'public' ? 1 : 0),
      'desc'
    ).map(removeUndefinedProps),
    dashboards,
  })
}

export const getSingleBetPoints = (
  betPoints: { x: number; y: number }[],
  contract: Contract
) => {
  const points = buildArray<{ x: number; y: number }>(
    contract.mechanism === 'cpmm-1' && {
      x: contract.createdTime,
      y: getInitialProbability(contract),
    },
    maxMinBin(betPoints, 500)
  )
  return points.map((p) => [p.x, p.y] as const)
}

export const getMultiBetPoints = (
  betPoints: { x: number; y: number; answerId: string | undefined }[],
  contract: MultiContract
) => {
  const { answers } = contract

  const rawPointsByAns = groupBy(betPoints, 'answerId')

  const pointsByAns = {} as { [answerId: string]: { x: number; y: number }[] }
  answers.forEach((ans) => {
    const points = sortBy(rawPointsByAns[ans.id] ?? [], 'x')
    pointsByAns[ans.id] = maxMinBin(points, 500)
  })

  return serializeMultiPoints(pointsByAns)
}

export const getAnswerProbAtEveryBetTime = (
  pointsByAnswerId: { [answerId: string]: { x: number; y: number }[] },
  contract: MultiContract
) => {
  const { answers, createdTime } = contract
  const allUniqueProbChangeTimes = new Set<number>([
    ...Object.values(pointsByAnswerId).flatMap((a) => a.map((p) => p.x)),
    createdTime,
  ])

  const sortedTimestamps = Array.from(allUniqueProbChangeTimes).sort(
    (a, b) => a - b
  )

  const answerInfo = answers.map((ans) => {
    const startingProb = getInitialAnswerProbability(contract, ans) ?? 0
    const probByTime = new Map<number, number>([
      [createdTime, startingProb],
      ...(pointsByAnswerId[ans.id] ?? []).map(
        (p) => [p.x, p.y] as [number, number]
      ),
    ])
    return { id: ans.id, startingProb, probByTime }
  })

  const currentProb: { [id: string]: number } = {}
  const pointsByAns: { [id: string]: { x: number; y: number }[] } = {}
  for (const ans of answerInfo) {
    currentProb[ans.id] = ans.startingProb
    pointsByAns[ans.id] = []
  }

  for (const t of sortedTimestamps) {
    for (const ans of answerInfo) {
      if (ans.probByTime.has(t)) {
        currentProb[ans.id] = ans.probByTime.get(t)!
      }
    }

    if (contract.shouldAnswersSumToOne) {
      let realSum = 0
      let staleSum = 0
      for (const ans of answerInfo) {
        if (ans.probByTime.has(t)) realSum += currentProb[ans.id]
        else staleSum += currentProb[ans.id]
      }
      if (staleSum > 0 && realSum < 1) {
        const scale = (1 - realSum) / staleSum
        for (const ans of answerInfo) {
          if (!ans.probByTime.has(t)) currentProb[ans.id] *= scale
        }
      } else {
        const total = realSum + staleSum
        if (total > 0) {
          for (const id in currentProb) currentProb[id] /= total
        }
      }
    }

    for (const ans of answerInfo) {
      pointsByAns[ans.id].push({ x: t, y: currentProb[ans.id] })
    }
  }

  return pointsByAns
}

export const shouldHideGraph = (contract: Contract) => {
  if (!isMultiCpmm(contract)) return false
  if (
    contract.outcomeType == 'NUMBER' ||
    contract.outcomeType == 'MULTI_NUMERIC' ||
    contract.outcomeType == 'DATE'
  )
    return false
  const defaultSort = getDefaultSort(contract)
  const sortedAnswers = sortAnswers(contract, contract.answers, defaultSort)
  const initialAnswers = getSortedAnswers(contract, sortedAnswers, defaultSort)

  return initialAnswers.length > ANSWERS_TO_HIDE_GRAPH
}
