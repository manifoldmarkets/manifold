import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  useFloating,
} from '@floating-ui/react'
import { CheckIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { MouseEvent, PointerEvent, useEffect, useRef, useState } from 'react'

import { useIsClient } from 'web/hooks/use-is-client'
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

/** How long the words stay up after a touch, which has no hover to end them. */
const SHOWN_AFTER_TOUCH_MS = 2500
/** Long enough for the pointer to cross from the button to the words. */
const HOVER_GRACE_MS = 150

/** Whether the keyboard put the focus here (yes, where a browser can't say). */
function keyboardFocused(element: Element) {
  try {
    return element.matches(':focus-visible')
  } catch {
    return true
  }
}

/**
 * The Esports switch in All sports' toolbar, beside Filters and the size of
 * its neighbours: the esports icon with a tick while esports shows, and
 * crossed out while it's hidden. Hovering says which; so does a tap, as it
 * flips it. Filters has the same choice (GameFeedTools).
 */
export function EsportsSwitch(props: EsportsChoice & { className?: string }) {
  const { on, setOn, className } = props
  // Three things hold the words up, each for as long as it lasts: a mouse
  // over the button or the words, keyboard focus, and the moment after a
  // touch (which has no hover to end it). None lets go for another.
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [touched, setTouched] = useState(false)
  const open = hovered || focused || touched
  const leaving = useRef<ReturnType<typeof setTimeout>>()
  const touchTimer = useRef<ReturnType<typeof setTimeout>>()
  // What pressed the button, for a click that doesn't say (not every
  // browser's does).
  const pressedWith = useRef<string>()
  // After a finger or a pen, a browser can report the mouse arriving at the
  // button or leaving it though no mouse moved. Until one does, what it says
  // of the mouse isn't taken.
  const mouseUnmoved = useRef(false)
  // Escape took the words down: with the focus still here, only the switch's
  // own keys bring them back.
  const escaped = useRef(false)
  useEffect(
    () => () => {
      clearTimeout(leaving.current)
      clearTimeout(touchTimer.current)
    },
    []
  )
  const { refs, floatingStyles } = useFloating({
    open,
    // Above the button, where the site's other tooltips go and clear of the
    // thumb that pressed it.
    placement: 'top',
    whileElementsMounted: autoUpdate,
    middleware: [offset(2), flip(), shift({ padding: 8 })],
  })
  // Escape takes the words down wherever the focus is, a press anywhere else
  // ends a touch's turn early, and the words go with the button when it
  // leaves the layout (a phone's open search field hides it).
  useEffect(() => {
    if (!open) return
    const close = () => {
      clearTimeout(leaving.current)
      clearTimeout(touchTimer.current)
      setHovered(false)
      setFocused(false)
      setTouched(false)
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      escaped.current = true
      // A mouse still over the button has to leave and come back.
      mouseUnmoved.current = false
      close()
    }
    const onPress = (event: Event) => {
      const target = event.target as Node | null
      if (
        refs.domReference.current?.contains(target) ||
        refs.floating.current?.contains(target)
      )
        return
      clearTimeout(touchTimer.current)
      setTouched(false)
    }
    const button = refs.domReference.current
    const gone =
      button instanceof Element && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (button.getClientRects().length === 0) close()
          })
        : undefined
    if (button instanceof Element) gone?.observe(button)
    // Both as the event goes down the page: an open menu (Filters) keeps its
    // Escape from coming back up.
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onPress, true)
    return () => {
      gone?.disconnect()
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onPress, true)
    }
  }, [open, refs])
  // A mouse only: a touch has no hover, and what it leaves behind isn't one.
  const hover = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') {
      mouseUnmoved.current = true
      return
    }
    if (mouseUnmoved.current) return
    clearTimeout(leaving.current)
    setHovered(true)
  }
  const unhover = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' || mouseUnmoved.current) return
    clearTimeout(leaving.current)
    leaving.current = setTimeout(() => setHovered(false), HOVER_GRACE_MS)
  }
  // The mouse's next real move, wherever it is, settles whether it's over
  // the button or the words.
  useEffect(() => {
    const onMove = (event: globalThis.PointerEvent) => {
      if (event.pointerType !== 'mouse' || !mouseUnmoved.current) return
      mouseUnmoved.current = false
      const target = event.target as Node | null
      clearTimeout(leaving.current)
      if (
        refs.domReference.current?.contains(target) ||
        refs.floating.current?.contains(target)
      )
        setHovered(true)
      else leaving.current = setTimeout(() => setHovered(false), HOVER_GRACE_MS)
    }
    document.addEventListener('pointermove', onMove, true)
    return () => document.removeEventListener('pointermove', onMove, true)
  }, [refs])
  const flipIt = (event: MouseEvent<HTMLButtonElement>) => {
    // A key's click has no press behind it.
    const native = event.nativeEvent as Partial<globalThis.PointerEvent>
    const type =
      event.detail === 0 ? '' : native.pointerType || pressedWith.current
    pressedWith.current = undefined
    escaped.current = false
    setOn(!on, 'button')
    // A key that flips it shows the words, whatever first put the focus here.
    setFocused(keyboardFocused(event.currentTarget))
    if (type === 'mouse') {
      mouseUnmoved.current = false
      clearTimeout(leaving.current)
      setHovered(true)
    }
    if (type === 'touch' || type === 'pen') {
      mouseUnmoved.current = true
      setTouched(true)
      clearTimeout(touchTimer.current)
      touchTimer.current = setTimeout(
        () => setTouched(false),
        SHOWN_AFTER_TOUCH_MS
      )
    }
  }
  return (
    <>
      <button
        ref={refs.setReference}
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="Show esports"
        // A thumb's size, in no more of the row than its neighbours take: the
        // press area is the row's height and runs into the gaps either side.
        className={clsx(
          'group -mx-1 flex h-11 shrink-0 items-center px-1 outline-none md:-mx-0.5 md:px-0.5',
          className
        )}
        onPointerDown={(event) => {
          pressedWith.current = event.pointerType
          if (event.pointerType !== 'mouse') mouseUnmoved.current = true
        }}
        onPointerCancel={() => {
          pressedWith.current = undefined
        }}
        onPointerEnter={hover}
        onPointerLeave={unhover}
        onFocus={(event) => {
          escaped.current = false
          setFocused(keyboardFocused(event.currentTarget))
        }}
        onBlur={() => {
          escaped.current = false
          setFocused(false)
        }}
        // A key pressed with the focus already here (after a tap, say) brings
        // the focus ring, and the ring holds the words. Read once the browser
        // has drawn it.
        onKeyDown={(event) => {
          if (event.key === 'Escape' || escaped.current) return
          const button = event.currentTarget
          setTimeout(() => {
            if (document.activeElement === button && !escaped.current)
              setFocused(keyboardFocused(button))
          })
        }}
        onClick={flipIt}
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
      {open && (
        <FloatingPortal>
          {/* For the eye only: the switch itself tells a screen reader. The
              pointer can rest on the words. */}
          <div
            ref={refs.setFloating}
            style={floatingStyles}
            className="text-ink-0 bg-ink-700 z-[70] w-max rounded px-2 py-1 text-sm font-medium"
            aria-hidden
            onPointerEnter={hover}
            onPointerLeave={unhover}
          >
            {on ? 'Showing esports' : 'Hiding esports'}
          </div>
        </FloatingPortal>
      )}
    </>
  )
}
