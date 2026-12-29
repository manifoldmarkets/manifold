import { useEffect, useRef } from 'react'

/**
 * Props for a button that does something else when a finger is held on it, as a
 * substitute for hover on touch screens. A mouse, a tap, the keyboard and a
 * screen reader all press the button through the browser's click event.
 */
export default function useLongTouch(
  onLongTouch = () => {},
  onClick = () => {},
  ms = 500
) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const isLongTouch = useRef(false)

  const cancel = () => clearTimeout(timer.current)
  useEffect(() => cancel, [])

  return {
    onTouchStart: () => {
      cancel()
      isLongTouch.current = false
      timer.current = setTimeout(() => {
        isLongTouch.current = true
        onLongTouch()
      }, ms)
    },
    onTouchMove: cancel,
    onTouchCancel: cancel,
    onTouchEnd: (e: React.TouchEvent<HTMLButtonElement>) => {
      cancel()
      // Lifting the finger after a long touch must not count as a click too.
      if (isLongTouch.current) e.preventDefault()
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
      // Holding Enter would click again and again.
      if (e.key === 'Enter' && e.repeat) e.preventDefault()
    },
    onClick: (e: React.MouseEvent<HTMLButtonElement, MouseEvent>) => {
      e.preventDefault()
      e.stopPropagation()
      onClick()
    },
  }
}
