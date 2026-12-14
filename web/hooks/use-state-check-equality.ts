import { isEqual } from 'lodash'
import { useCallback, useState } from 'react'

export const useStateCheckEquality = <T>(initialState: T) => {
  const [state, setState] = useState(initialState)

  // Compared in React's update queue, with the state the earlier updates
  // left, whatever their priority: a set equal to it keeps the state as it is
  // (and its identity), and the last set applies.
  const checkSetState = useCallback((next: T) => {
    setState((prev) => (isEqual(prev, next) ? prev : next))
  }, [])

  return [state, checkSetState] as const
}
