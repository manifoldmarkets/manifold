import { isEqual } from 'lodash'
import { useCallback, useRef, useState } from 'react'

export const useStateCheckEquality = <T>(initialState: T) => {
  const [state, setState] = useState(initialState)

  // The latest state set, or rendered since: a set is compared with it, so
  // one equal to the state rendered still applies after a different one
  // React hasn't rendered yet.
  const latest = useRef(state)
  const rendered = useRef(state)
  if (rendered.current !== state) {
    rendered.current = state
    latest.current = state
  }

  const checkSetState = useCallback((next: T) => {
    if (!isEqual(latest.current, next)) {
      latest.current = next
      setState(next)
    }
  }, [])

  return [state, checkSetState] as const
}
