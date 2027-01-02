import { safeJsonParse } from 'common/util/json'
import { useEffect, useState } from 'react'
import { useEvent } from 'client-common/hooks/use-event'

let store: { [key: string]: any } = {}
export function isFunction<T>(
  value: T | ((prevState: T) => T)
): value is (prevState: T) => T {
  return typeof value === 'function'
}
export const usePersistentInMemoryState = <T>(initialValue: T, key: string) => {
  // A function, so that the stored JSON is parsed on the first render only.
  const [state, setState] = useState<T>(
    () => safeJsonParse(store[key]) ?? initialValue
  )

  useEffect(() => {
    const storedValue = safeJsonParse(store[key]) ?? initialValue
    setState(storedValue as T)
  }, [key])

  // Saved here even if the store has been replaced since: a late answer for the
  // account that was left must not reach the next one.
  const [storeAtMount] = useState(() => store)
  const saveState = useEvent((newState: T | ((prevState: T) => T)) => {
    setState((prevState) => {
      const updatedState = isFunction(newState) ? newState(prevState) : newState
      storeAtMount[key] = JSON.stringify(updatedState)
      return updatedState
    })
  })

  return [state, saveState] as const
}

export const removePersistentInMemoryState = (key: string) => {
  delete store[key]
}

/** For when the page leaves an account: see forgetAccountData on the web. */
export const clearPersistentInMemoryState = () => {
  store = {}
}
