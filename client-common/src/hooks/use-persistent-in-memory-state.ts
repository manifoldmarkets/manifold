import { safeJsonParse } from 'common/util/json'
import { useEffect, useState } from 'react'
import { useEvent } from 'client-common/hooks/use-event'

const store: { [key: string]: any } = {}
export function isFunction<T>(
  value: T | ((prevState: T) => T)
): value is (prevState: T) => T {
  return typeof value === 'function'
}
export const usePersistentInMemoryState = <T>(initialValue: T, key: string) => {
  const [state, setState] = useState<T>(
    safeJsonParse(store[key]) ?? initialValue
  )

  useEffect(() => {
    const storedValue = safeJsonParse(store[key]) ?? initialValue
    setState(storedValue as T)
  }, [key])

  const saveState = useEvent((newState: T | ((prevState: T) => T)) => {
    setState((prevState) => {
      const updatedState = isFunction(newState) ? newState(prevState) : newState
      store[key] = JSON.stringify(updatedState)
      return updatedState
    })
  })

  return [state, saveState] as const
}

/** usePersistentInMemoryState, but the state always belongs to the current
 * key: a render with a new key starts from the state stored under it, with
 * no render or update in between still holding the previous key's. Use it
 * when an update merges into what's stored (e.g. a read placed against the
 * list shown), which mustn't merge into another key's. */
export const useKeyedPersistentInMemoryState = <T>(
  initialValue: T,
  key: string
) => {
  const stored = (): T => safeJsonParse(store[key]) ?? initialValue
  const [state, setState] = useState(() => ({ key, value: stored() }))
  let current = state
  if (state.key !== key) {
    // React renders again at once, before committing (or drops this render
    // and the update with it).
    current = { key, value: stored() }
    setState(current)
  }

  const saveState = useEvent((newState: T | ((prevState: T) => T)) => {
    setState((prev) => {
      const prevState = prev.key === key ? prev.value : stored()
      const updatedState = isFunction(newState) ? newState(prevState) : newState
      // Unchanged, nothing is stored or rendered again.
      if (prev.key === key && Object.is(updatedState, prevState)) return prev
      store[key] = JSON.stringify(updatedState)
      return { key, value: updatedState }
    })
  })

  return [current.value, saveState] as const
}

// Whether a state is stored under key, so a hook mounting with it restores it.
export const hasPersistentInMemoryState = (key: string) => key in store

export const removePersistentInMemoryState = (key: string) => {
  delete store[key]
}
