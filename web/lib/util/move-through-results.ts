import { KeyboardEvent } from 'react'

// For the element around a search field and its results, each marked with
// data-result: Down goes from the field into the results, and Up and Down go
// between them.
export const moveThroughResults = (e: KeyboardEvent<HTMLElement>) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  // Choosing how to write a word, in Japanese for one, uses the arrows too.
  if (e.nativeEvent.isComposing) return
  const stops = Array.from(
    e.currentTarget.querySelectorAll<HTMLElement>(
      'input, [data-result] > button'
    )
  )
  const at = stops.indexOf(e.target as HTMLElement)
  const next = stops[at + (e.key === 'ArrowDown' ? 1 : -1)]
  if (at === -1 || !next) return
  e.preventDefault()
  next.focus()
}
