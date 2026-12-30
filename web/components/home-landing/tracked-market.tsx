import { ReactNode } from 'react'

import { Contract, contractPath } from 'common/contract'
import { HomeTabKey } from 'common/home/home-types'
import { useTrackHome } from './home-tracking'

// Browse buttons stop propagation. Observe the initial press in capture,
// without changing the button's sign-in, ticket or navigation behavior.
export function TrackedMarket(props: {
  market: Pick<Contract, 'id' | 'slug' | 'creatorUsername'>
  block: 'featured' | 'live' | 'movers' | 'grid'
  tab?: HomeTabKey
  rank: number
  children: ReactNode
  className?: string
}) {
  const { market, block, tab, rank, children, className } = props
  const trackHome = useTrackHome()
  return (
    <div
      className={className}
      onClickCapture={(event) => {
        const target = event.target
        // Dialogs rendered in portals still bubble through the React tree.
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target)
        )
          return
        const action = target.closest('button, a')
        const fields = { block, tab, rank, contractId: market.id }
        if (action?.getAttribute('href') === contractPath(market))
          trackHome('home card click', fields)
        else if (
          action?.matches(
            'button[aria-haspopup="dialog"], button[aria-label^="Bet on "], [data-home-bet] button'
          )
        )
          trackHome('home bet press', fields)
      }}
    >
      {children}
    </div>
  )
}
