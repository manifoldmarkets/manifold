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
 * list shown), which mustn't merge into another key's. An update is told
 * when its base is what's stored rather than the state this view showed
 * (fromStore): another view of the key may have stored it. onRestore is
 * called before the view takes up what another view stored after it
 * rendered (see below); also when the store changed by an update of this
 * view's own not yet rendered. With shared, views of the key keep one list:
 * an update starts from what's stored whenever another view (or an update of
 * this view's that wasn't stored) left the store different from what this
 * view shows, so each update builds on the last one stored, in the order
 * React runs them. */
export const useKeyedPersistentInMemoryState = <T>(
  initialValue: T,
  key: string,
  onRestore?: () => void,
  shared = false
) => {
  // With the stored JSON it was parsed from, to tell when another view of the
  // key stores to it.
  const stored = () => {
    const raw: string | undefined = store[key]
    return { key, value: (safeJsonParse(raw) ?? initialValue) as T, raw }
  }
  const [state, setState] = useState(stored)
  let current = state
  if (state.key !== key) {
    // React renders again at once, before committing. If it drops this
    // render instead, the next update's base is the state that render left,
    // which may be for another key (see saveState).
    current = stored()
    setState(current)
  }

  // Another view of the key can store to it after this render read it, e.g.
  // between this view's commit and its effects: the state is taken from the
  // store again once effects run, as usePersistentInMemoryState takes it.
  useEffect(() => {
    if (store[key] === undefined || store[key] === current.raw) return
    onRestore?.()
    setState((prev) =>
      prev.key !== key || store[key] === undefined || store[key] === prev.raw
        ? prev
        : stored()
    )
  }, [key])

  // With local, the update is this view's alone: nothing is stored (e.g. to
  // drop what it shows without storing its list over a newer one another
  // view stored).
  const saveState = useEvent(
    (
      newState: T | ((prevState: T, fromStore: boolean) => T),
      options?: { local?: boolean }
    ) => {
      // What this update stored, if React runs it again (e.g. StrictMode).
      let wrote: string | undefined
      setState((prev) => {
        const raw: string | undefined = store[key]
        // A base for another key (e.g. left by a render React dropped), or
        // when shared one the store has moved on from: the update starts from
        // what's stored under its key.
        const fromStore =
          prev.key !== key ||
          (shared && raw !== undefined && raw !== prev.raw && raw !== wrote)
        const prevState = fromStore ? stored().value : prev.value
        const updatedState =
          typeof newState === 'function'
            ? (newState as (prevState: T, fromStore: boolean) => T)(
                prevState,
                fromStore
              )
            : newState
        // Unchanged, nothing is stored or rendered again.
        if (!fromStore && Object.is(updatedState, prevState)) return prev
        const next = JSON.stringify(updatedState)
        if (!options?.local) store[key] = wrote = next
        return { key, value: updatedState, raw: next }
      })
    }
  )

  return [current.value, saveState] as const
}

/** Updates what's stored under key, if anything, from its latest value. Views
 * of the key take it up when they next restore it. */
export const updatePersistentInMemoryState = <T>(
  key: string,
  update: (value: T) => T
) => {
  const raw: string | undefined = store[key]
  if (raw === undefined) return
  const value = safeJsonParse(raw) as T
  const next = update(value)
  if (!Object.is(next, value)) store[key] = JSON.stringify(next)
}

// Whether a state is stored under key, so a hook mounting with it restores it.
export const hasPersistentInMemoryState = (key: string) => key in store

export const removePersistentInMemoryState = (key: string) => {
  delete store[key]
}
