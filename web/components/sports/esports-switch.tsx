import { CheckIcon } from '@heroicons/react/solid'
import clsx from 'clsx'

import { Tooltip } from 'web/components/widgets/tooltip'
import { useIsClient } from 'web/hooks/use-is-client'
import { useIsMobile } from 'web/hooks/use-is-mobile'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'
import { track } from 'web/lib/service/analytics'
import { ESPORTS_SPORT } from './esports-switch-state'
import { SportNavIcon } from './sport-nav-icon'

/** Where the choice was made: the toolbar's button, Filters, the empty feed. */
export type EsportsControl = 'button' | 'filters' | 'empty'

/** All sports' Esports choice, as its controls take it. */
export type EsportsChoice = {
  on: boolean
  setOn: (on: boolean, from: EsportsControl) => void
}

/**
 * Whether All sports shows esports: off until the visitor switches it on,
 * and remembered on this device. The third value is whether the saved choice
 * has been read yet.
 */
export function useShowEsports() {
  // Saved as "shown", the choice that isn't the default, so a saved choice is
  // there on the first render after the page's first load: the saved-state
  // hook's first read keeps a `true` and takes a `false` for nothing saved.
  // (While esports showed by default the choice was saved the other way
  // round, as `sports-hide-esports`. That key is no longer read.)
  const [shown, setShown, ready] = usePersistentLocalState<boolean>(
    false,
    'sports-show-esports'
  )
  const isClient = useIsClient()
  const set = (on: boolean, from: EsportsControl) => {
    if (on === shown) return
    setShown(on)
    track('sports esports switch', { on, from })
  }
  return [shown, set, ready || isClient] as const
}

/** How long the words stay up after a tap on a phone. */
const SHOWN_AFTER_TAP_MS = 2500

/**
 * The Esports switch in All sports' toolbar, beside Filters and the size of
 * its neighbours: the esports icon with a tick while esports shows, and
 * crossed out while it's hidden. Hovering says which; so does a tap, as it
 * flips it. Filters has the same choice (GameFeedTools).
 */
export function EsportsSwitch(props: EsportsChoice & { className?: string }) {
  const { on, setOn, className } = props
  const isMobile = useIsMobile()
  return (
    <Tooltip
      text={on ? 'Showing esports' : 'Hiding esports'}
      // A tap on a phone shows the words too, and has no hover to end them.
      autoHideDuration={isMobile ? SHOWN_AFTER_TAP_MS : undefined}
      className={clsx('flex shrink-0', className)}
    >
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="Show esports"
        // A thumb's size, in no more of the row than its neighbours take: the
        // press area is the row's height and runs into the gaps either side.
        className="group -mx-1 flex h-11 items-center px-1 outline-none md:-mx-0.5 md:px-0.5"
        onClick={() => setOn(!on, 'button')}
      >
        {/* The icon alone until there's a desktop's room: from 768px the
            toolbar shares the tab row. Both states keep the toolbar's text
            colour: the tick and the lines through say which. */}
        <span className="text-ink-600 group-hover:bg-canvas-100 group-hover:text-ink-700 group-focus-visible:ring-primary-500 flex h-9 min-w-[2.25rem] items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-semibold group-focus-visible:ring-2">
          <span className="relative flex">
            <SportNavIcon sport={ESPORTS_SPORT} className="h-5 w-5 shrink-0" />
            {on ? (
              <span
                aria-hidden
                className="text-canvas-0 ring-canvas-0 group-hover:ring-canvas-100 absolute -bottom-1 -right-1.5 flex h-3 w-3 items-center justify-center rounded-full bg-teal-700 ring-2"
              >
                <CheckIcon className="h-2.5 w-2.5" />
              </span>
            ) : (
              <span
                aria-hidden
                className="absolute left-1/2 top-1/2 h-[1.5px] w-[26px] -translate-x-1/2 -translate-y-1/2 rotate-45 rounded-full bg-current"
              />
            )}
          </span>
          <span className={clsx('hidden lg:inline', !on && 'line-through')}>
            Esports
          </span>
        </span>
      </button>
    </Tooltip>
  )
}
