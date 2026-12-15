import clsx from 'clsx'
import { maxBy } from 'lodash'
import Link from 'next/link'

import { getDisplayProbability } from 'common/calculate'
import {
  clampChange,
  Contract,
  contractPath,
  dayProbChange,
  isMultiCpmm,
} from 'common/contract'
import { formatSportsPrice } from 'common/sports-price'
import { ContractStatusLabel } from 'web/components/contract/contracts-table'
import { useLiveContract } from 'web/hooks/use-contract'
import { TrackedMarket } from './tracked-market'

export function MoverRow(props: { contract: Contract; rank: number }) {
  const contract = useLiveContract(props.contract)
  const move = dailyMove(contract)
  return (
    <TrackedMarket
      market={contract}
      block="movers"
      rank={props.rank}
      className="flex flex-1"
    >
      <Link
        href={contractPath(contract)}
        className="hover:bg-canvas-50 flex w-full items-center justify-between gap-3 px-4 py-2"
      >
        <div className="min-w-0">
          <div className="line-clamp-2 text-sm font-medium">
            {contract.question}
          </div>
          {move?.answer && (
            <div className="text-ink-600 truncate text-xs">{move.answer}</div>
          )}
        </div>
        <div className="flex shrink-0 flex-col items-end">
          {move ? (
            <>
              <span className="font-semibold tabular-nums">
                {formatSportsPrice(move.prob)}
              </span>
              {move.points > 0 && (
                <span
                  className={clsx(
                    'whitespace-nowrap text-sm font-semibold tabular-nums',
                    move.up ? 'text-teal-700' : 'text-scarlet-700'
                  )}
                >
                  {move.up ? '+' : '−'}
                  {move.points} pts
                </span>
              )}
            </>
          ) : (
            <ContractStatusLabel contract={contract} />
          )}
        </div>
      </Link>
    </TrackedMarket>
  )
}

function dailyMove(contract: Contract) {
  if (contract.outcomeType === 'BINARY') {
    return {
      prob: getDisplayProbability(contract),
      points: dayProbChange(contract),
      up: contract.probChanges?.day > 0,
      answer: undefined,
    }
  }
  if (!isMultiCpmm(contract)) return undefined
  const answer = maxBy(
    contract.answers.filter(
      (a) =>
        !a.resolution &&
        Number.isFinite(a.prob) &&
        Number.isFinite(a.probChanges?.day)
    ),
    (a) => Math.abs(clampChange(a.prob, a.probChanges.day))
  )
  if (!answer) return undefined
  return {
    prob: answer.prob,
    points: Math.abs(
      Math.round(clampChange(answer.prob, answer.probChanges.day) * 100)
    ),
    up: answer.probChanges.day > 0,
    answer: answer.text,
  }
}
