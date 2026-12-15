import { UserIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import Link from 'next/link'

import { Contract, contractPath } from 'common/contract'
import { HomeTabKey } from 'common/home/home-types'
import { shortFormatNumber } from 'common/util/format'
import { removeEmojis } from 'common/util/string'
import { Action } from 'web/components/contract/contract-table-action'
import { MarketTitleLabel } from 'web/components/contract/market-title-label'
import { BoostedTag } from 'web/components/browse-v2/market-card'
import { useHomeContract } from './use-home-contract'
import { track } from 'web/lib/service/analytics'
import { BinaryBetButtons, GridTradeButton } from './home-bet-buttons'
import { MarketPrices } from './market-prices'
import { PerpTrade } from './perp-trade'
import { TrackedMarket } from './tracked-market'

export function GridCard(props: {
  contract: Contract
  tab: HomeTabKey
  rank: number
}) {
  const { tab, rank } = props
  const contract = useHomeContract(props.contract)
  if (!contract) return null
  const multipleChoice = contract.outcomeType === 'MULTIPLE_CHOICE'
  const traders = contract.uniqueBettorCount ?? 0

  // Keep the buttons outside the market link so a press only opens the bet.
  return (
    <TrackedMarket
      market={contract}
      block="grid"
      rank={rank}
      tab={tab}
      className="border-ink-200 bg-canvas-0 hover:border-primary-300 dark:border-ink-300 flex min-h-[9.5rem] min-w-0 flex-col gap-2 rounded-xl border p-3 transition-colors sm:gap-3"
    >
      <Link
        href={contractPath(contract)}
        onClick={() =>
          track('click browse contract', {
            slug: contract.slug,
            contractId: contract.id,
            boosted: contract.boosted,
            section: 'home grid',
          })
        }
        className="group grid flex-1 grid-cols-[minmax(0,1fr)_auto] content-between items-center gap-2 sm:flex sm:flex-col sm:items-stretch"
      >
        <h3
          className={clsx(
            'text-ink-1000 group-hover:text-primary-700 line-clamp-3 font-semibold leading-5 sm:min-h-[4.5rem] sm:leading-6',
            !multipleChoice && 'col-span-2'
          )}
        >
          <MarketTitleLabel contract={contract} className="mr-1" />
          {removeEmojis(contract.question)}
        </h3>
        <div
          className={clsx(
            'flex min-w-0 flex-1 flex-col justify-center sm:min-h-[4.5rem]',
            multipleChoice && 'col-span-2'
          )}
        >
          <MarketPrices contract={contract} />
        </div>
        <span
          className={clsx(
            'text-ink-600 flex items-center gap-1 text-xs',
            multipleChoice && 'col-start-2 row-start-1 self-start sm:self-auto'
          )}
        >
          {contract.boosted && <BoostedTag iconOnly />}
          <UserIcon aria-hidden className="h-3.5 w-3.5" />
          {shortFormatNumber(traders)} {traders === 1 ? 'trader' : 'traders'}
        </span>
      </Link>
      {contract.mechanism === 'perp' ? (
        <PerpTrade contract={contract} />
      ) : contract.outcomeType === 'POLL' ? (
        <Action contract={contract} />
      ) : contract.outcomeType === 'BINARY' && !contract.isResolved ? (
        <BinaryBetButtons contract={contract} />
      ) : (
        <GridTradeButton contract={contract} />
      )}
    </TrackedMarket>
  )
}
