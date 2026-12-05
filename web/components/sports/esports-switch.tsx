import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  useDismiss,
  useFloating,
  useFocus,
  useHover,
  useInteractions,
} from '@floating-ui/react'
import { CheckIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { useEffect, useState } from 'react'

import { useIsClient } from 'web/hooks/use-is-client'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'
import { track } from 'web/lib/service/analytics'
import { ESPORTS_SPORT } from './esports-switch-state'
import { SportNavIcon } from './sport-nav-icon'

/** All sports' Esports choice, as each of its controls takes it. */
export type EsportsChoice = { on: boolean; setOn: (on: boolean) => void }

/** Where the choice was made: the league row, Filters, or the empty feed. */
type EsportsControl = 'button' | 'filters' | 'empty'

/**
 * Whether All sports shows esports: on until the visitor switches it off,
 * and remembered on this device. The third value is whether the saved choice
 * has been read yet.
 */
export function useShowEsports() {
  // Saved as "hidden", so a saved choice is there on the first render after
  // the page's first load: the saved-state hook's first read keeps a `true`
  // and takes a `false` for nothing saved.
  const [hidden, setHidden, ready] = usePersistentLocalState<boolean>(
    false,
    'sports-hide-esports'
  )
  const isClient = useIsClient()
  const set = (on: boolean, from: EsportsControl) => {
    if (on === !hidden) return
    setHidden(!on)
    track('sports esports switch', { on, from })
  }
  return [!hidden, set, ready || isClient] as const
}

/** How long the words stay up after a tap, which has no hover to end them. */
const SHOWN_AFTER_TAP_MS = 2500

/**
 * The Esports switch at the end of All sports' league row, small enough for
 * a phone: the esports icon with a tick while esports shows, and crossed out
 * while it's hidden. Hovering says which; so does a tap, as it flips it.
 * Filters has the same choice (GameFeedTools).
 */
export function EsportsSwitch(props: EsportsChoice) {
  const { on, setOn } = props
  const [open, setOpen] = useState(false)
  // Counts the taps: each starts the wait to take the words down again.
  const [taps, setTaps] = useState(0)
  useEffect(() => {
    if (!taps) return
    const timer = setTimeout(() => setOpen(false), SHOWN_AFTER_TAP_MS)
    return () => clearTimeout(timer)
  }, [taps])
  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'bottom-end',
    whileElementsMounted: autoUpdate,
    middleware: [offset(2), flip(), shift({ padding: 8 })],
  })
  const { getReferenceProps, getFloatingProps } = useInteractions([
    useHover(context, { mouseOnly: true }),
    useFocus(context),
    useDismiss(context),
  ])
  return (
    // The row is as tall as its league links: this takes the slot's padding.
    <div className="border-ink-200 -my-0.5 border-l pl-1">
      <button
        ref={refs.setReference}
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="Show esports"
        className="group flex min-h-[44px] items-center rounded-md focus-visible:outline-offset-[-2px]"
        {...getReferenceProps({
          onClick: () => {
            setOn(!on)
            setOpen(true)
            setTaps((n) => n + 1)
          },
        })}
      >
        <span
          className={clsx(
            // On a phone it's the icon alone, a thumb wide.
            'group-hover:bg-ink-50 flex h-[34px] items-center gap-2 rounded-[5px] px-3 text-xs font-medium sm:px-2',
            on
              ? 'text-ink-600 group-hover:text-ink-1000'
              : 'text-ink-400 group-hover:text-ink-600'
          )}
        >
          <span className="relative flex">
            <SportNavIcon sport={ESPORTS_SPORT} className="h-5 w-5 shrink-0" />
            {on ? (
              <span
                aria-hidden
                className="ring-canvas-0 group-hover:ring-ink-50 absolute -bottom-1 -right-1.5 flex h-3 w-3 items-center justify-center rounded-full bg-teal-500 text-white ring-2"
              >
                <CheckIcon className="h-2.5 w-2.5" />
              </span>
            ) : (
              <span
                aria-hidden
                className="bg-ink-600 absolute left-1/2 top-1/2 h-[1.5px] w-[26px] -translate-x-1/2 -translate-y-1/2 rotate-45 rounded-full"
              />
            )}
          </span>
          <span className={clsx('hidden sm:inline', !on && 'line-through')}>
            Esports
          </span>
        </span>
      </button>
      {open && (
        <FloatingPortal>
          <div
            ref={refs.setFloating}
            style={floatingStyles}
            className="text-ink-0 bg-ink-700 z-[70] w-max rounded px-2 py-1 text-sm font-medium"
            {...getFloatingProps()}
          >
            {on ? 'Showing esports' : 'Hiding esports'}
          </div>
        </FloatingPortal>
      )}
    </div>
  )
}
