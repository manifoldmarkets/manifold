import clsx from 'clsx'
import { maxBy } from 'lodash'
import Link from 'next/link'
import { useEffect } from 'react'

import { getDisplayProbability } from 'common/calculate'
import {
  clampChange,
  Contract,
  contractPath,
  dayProbChange,
  isMultiCpmm,
} from 'common/contract'
import { formatSportsPrice } from 'common/sports-price'
import { isHomeMove } from 'common/home/select-home'
import { BoostedTag } from 'web/components/browse-v2/market-card'
import { useHomeContract } from './use-home-contract'
import { TrackedMarket } from './tracked-market'

export function MoverRow(props: {
  contract: Contract
  rank: number
  onFlat: (id: string) => void
}) {
  const contract = useHomeContract(props.contract)
  const move = contract && dailyMove(contract)
  useEffect(() => {
    if (contract && !move) props.onFlat(contract.id)
  }, [contract, move, props.onFlat])
  if (!contract || !move) return null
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
          {contract.boosted && (
            <div className="text-xs">
              <BoostedTag />
            </div>
          )}
          <div className="line-clamp-2 text-sm font-medium">
            {contract.question}
          </div>
          {move.answer && (
            <div className="text-ink-600 truncate text-xs">{move.answer}</div>
          )}
        </div>
        <div className="flex shrink-0 flex-col items-end">
          <span className="font-semibold tabular-nums">
            {formatSportsPrice(move.prob)}
          </span>
          <span
            className={clsx(
              'whitespace-nowrap text-sm font-semibold tabular-nums',
              move.up ? 'text-teal-700' : 'text-scarlet-700'
            )}
          >
            {move.up ? '+' : '−'}
            {move.points} pts
          </span>
        </div>
      </Link>
    </TrackedMarket>
  )
}

function dailyMove(contract: Contract) {
  if (contract.outcomeType === 'BINARY') {
    const points = dayProbChange(contract)
    if (
      !points ||
      !isHomeMove(clampChange(contract.prob, contract.probChanges?.day))
    )
      return undefined
    return {
      prob: getDisplayProbability(contract),
      points,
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
  const change = clampChange(answer.prob, answer.probChanges.day)
  if (!isHomeMove(change)) return undefined
  return {
    prob: answer.prob,
    points: Math.abs(Math.round(change * 100)),
    up: answer.probChanges.day > 0,
    answer: answer.text,
  }
}
