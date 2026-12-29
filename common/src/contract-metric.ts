import { keyBy, maxBy, sumBy } from 'lodash'
import { Contract, isMultiCpmm } from './contract'

export type ContractMetric = {
  id: number
  userId: string
  contractId: string
  answerId: string | null
  lastBetTime: number
  lastProb: number | null
  hasNoShares: boolean
  hasShares: boolean
  hasYesShares: boolean
  invested: number
  loan: number // Free loan (interest-free)
  marginLoan: number // Margin loan (with interest)
  maxSharesOutcome: string | null
  totalShares: {
    [outcome: string]: number
  }
  totalSpent: // This is what's currently spent by outcome
  | {
        [outcome: string]: number
      }
    | undefined
  payout: number
  totalAmountSold: number // This is the sum of all negative amounts/redemptions
  totalAmountInvested: number // This is the sum of all positive amounts
  profit: number
  profitPercent: number
  previousProfit?: number
  from:
    | {
        // Most current UI consumers render day/week; PERPs also populate month.
        [period: string]: {
          profit: number
          profitPercent: number
          invested: number
          prevValue: number
          value: number
        }
      }
    | undefined
  /*@deprecated join with users table*/
  userUsername?: string
  /*@deprecated join with users table*/
  userName?: string
  /*@deprecated join with user table*/
  userAvatarUrl?: string
}

export type ContractMetricsByOutcome = Record<string, ContractMetric[]>

export const isSummary = (
  metric: ContractMetric | Omit<ContractMetric, 'id'>
) => metric.answerId === null

export const getMaxSharesOutcome = (metric: ContractMetric | undefined) => {
  return (
    metric?.maxSharesOutcome ??
    maxBy(Object.entries(metric?.totalShares ?? {}), ([, value]) => value)?.[0]
  )
}

/** The most a user's position in a market can pay out, from their metrics. */
export const getMostToWin = (contract: Contract, metrics: ContractMetric[]) => {
  if (!isMultiCpmm(contract) || !contract.shouldAnswersSumToOne) {
    const summary = metrics.find(isSummary)
    const outcome = getMaxSharesOutcome(summary)
    return (outcome && summary?.totalShares[outcome]) || 0
  }
  const metricByAnswer = keyBy(metrics, 'answerId')
  const shares = contract.answers
    // One that resolved before the market did is paid already and can't win.
    .filter((a) => contract.isResolved || !a.resolution)
    .map((a) => metricByAnswer[a.id]?.totalShares ?? {})
  // One answer wins: its YES shares pay, and the NO shares on all the others.
  const totalNo = sumBy(shares, (s) => s.NO ?? 0)
  return Math.max(0, ...shares.map((s) => totalNo + (s.YES ?? 0) - (s.NO ?? 0)))
}
