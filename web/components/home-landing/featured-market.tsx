import Link from 'next/link'

import { contractPath, isMultiCpmm } from 'common/contract'
import { HomeFeatured } from 'common/home/home-types'
import { TradeButton } from 'web/components/browse-v2/market-card'
import { useLiveContract } from 'web/hooks/use-contract'
import { BinaryBetButtons } from './home-bet-buttons'
import { MarketPrices } from './market-prices'
import { PerpTrade } from './perp-trade'
import { TrackedMarket } from './tracked-market'

export function FeaturedMarket(props: { market: HomeFeatured; rank: number }) {
  const { market, rank } = props
  const contract = useLiveContract(market.contract)
  const hasAnswerButtons =
    contract.outcomeType === 'MULTIPLE_CHOICE' && isMultiCpmm(contract)
  return (
    <TrackedMarket
      market={contract}
      block="featured"
      rank={rank}
      className="border-ink-200 bg-canvas-0 dark:border-ink-300 relative isolate flex min-h-[18rem] flex-1 flex-col gap-4 rounded-xl border p-4 sm:p-5"
    >
      <h3 className="text-ink-1000 line-clamp-3 text-xl font-semibold leading-snug sm:text-2xl">
        <Link
          href={contractPath(contract)}
          className="hover:text-primary-700 after:absolute after:inset-0 after:z-10"
        >
          {contract.question}
        </Link>
      </h3>
      <MarketPrices contract={contract} tradersToday={market.tradersToday} />
      {!hasAnswerButtons && (
        <div className="relative z-20">
          {contract.outcomeType === 'BINARY' && !contract.isResolved ? (
            <BinaryBetButtons contract={contract} featured />
          ) : contract.mechanism === 'perp' ? (
            <PerpTrade contract={contract} />
          ) : (
            <TradeButton contract={contract} />
          )}
        </div>
      )}
    </TrackedMarket>
  )
}
