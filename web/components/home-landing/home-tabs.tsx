import clsx from 'clsx'

import { HomeTab, HomeTabKey } from 'common/home/home-types'
import { useTrackHome } from './home-tracking'

export function HomeTabs(props: {
  tabs: HomeTab[]
  active: HomeTabKey
  onSelect: (key: HomeTabKey) => void
}) {
  const trackHome = useTrackHome()
  return (
    <nav
      aria-label="Market categories"
      className="scrollbar-hide -mx-3 flex snap-x scroll-px-3 gap-2 overflow-x-auto px-3 py-1 sm:mx-0 sm:scroll-px-0 sm:px-0"
    >
      {props.tabs.map(({ key, label }, index) => (
        <button
          key={key}
          type="button"
          aria-pressed={key === props.active}
          aria-controls="home-markets"
          onClick={() => {
            if (key === props.active) return
            props.onSelect(key)
            trackHome('home tab select', {
              block: 'tabs',
              tab: key,
              rank: index + 1,
            })
          }}
          className={clsx(
            'focus-visible:ring-primary-500 min-w-[26%] shrink-0 snap-start whitespace-nowrap rounded-full px-3.5 py-1.5 text-sm font-semibold focus-visible:ring-2 focus-visible:ring-inset min-[360px]:min-w-[20%] sm:min-w-0',
            key === props.active
              ? 'bg-primary-100 text-primary-800'
              : 'bg-ink-100 text-ink-700 hover:bg-ink-200'
          )}
        >
          {label}
        </button>
      ))}
    </nav>
  )
}
