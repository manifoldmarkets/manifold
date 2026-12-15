import { UserGroupIcon } from '@heroicons/react/outline'
import clsx from 'clsx'
import { orderBy } from 'lodash'

import { getDisplayProbability } from 'common/calculate'
import { Contract, isMultiCpmm } from 'common/contract'
import { formatSportsPrice } from 'common/sports-price'
import { formatWithCommas } from 'common/util/format'
import { ProbSparkline } from 'web/components/browse-v2/prob-sparkline'
import { ContractStatusLabel } from 'web/components/contract/contracts-table'
import { GridSparkline } from './grid-sparkline'
import { FeaturedAnswerBet } from './home-bet-buttons'

export function MarketPrices(props: {
  contract: Contract
  tradersToday?: number
}) {
  const { contract, tradersToday } = props
  const featured = tradersToday !== undefined
  const traders = featured && (
    <span className="text-ink-600 flex items-center gap-1.5 text-sm">
      <UserGroupIcon aria-hidden className="h-4 w-4" />
      {formatWithCommas(tradersToday)}{' '}
      {tradersToday === 1 ? 'trader' : 'traders'} today
    </span>
  )

  if (contract.outcomeType === 'BINARY' && !contract.isResolved) {
    return (
      <div className="flex flex-1 flex-col justify-center gap-2 sm:gap-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <div className="flex items-baseline gap-1.5">
            <span
              className={clsx(
                'text-ink-1000 font-semibold tabular-nums',
                featured ? 'text-4xl' : 'text-2xl'
              )}
            >
              {formatSportsPrice(getDisplayProbability(contract))}
            </span>
            <span className="text-ink-600 text-sm">chance</span>
          </div>
          {traders}
        </div>
        {featured ? (
          <ProbSparkline contract={contract} className="min-h-[5rem] flex-1" />
        ) : (
          <GridSparkline contract={contract} />
        )}
      </div>
    )
  }
  if (contract.outcomeType === 'MULTIPLE_CHOICE' && isMultiCpmm(contract)) {
    const answers = orderBy(
      contract.answers.filter(
        (answer) => !answer.resolution && Number.isFinite(answer.prob)
      ),
      'prob',
      'desc'
    ).slice(0, 2)
    return (
      <div
        className={clsx(
          'flex flex-1 flex-col justify-center',
          featured ? 'gap-3' : 'gap-1 sm:gap-2'
        )}
      >
        {traders}
        {answers.map((answer) => (
          <div key={answer.id} className="flex items-center gap-3">
            <div className="bg-ink-100 relative min-w-0 flex-1 overflow-hidden rounded-md">
              <div
                className="bg-primary-200/60 absolute inset-y-0 left-0"
                style={{
                  width: `${Math.min(1, Math.max(0, answer.prob)) * 100}%`,
                }}
              />
              <div
                className={clsx(
                  'relative flex items-center justify-between gap-2',
                  featured ? 'h-12 px-3' : 'px-2 py-0.5 text-sm sm:py-1'
                )}
              >
                <span className="truncate" title={answer.text}>
                  {answer.text}
                </span>
                <span className="font-semibold tabular-nums">
                  {formatSportsPrice(answer.prob)}
                </span>
              </div>
            </div>
            {featured && (
              <FeaturedAnswerBet contract={contract} answer={answer} />
            )}
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className="flex flex-1 flex-wrap items-center gap-3">
      <ContractStatusLabel
        contract={contract}
        className="text-xl font-semibold"
      />
      {traders}
    </div>
  )
}
