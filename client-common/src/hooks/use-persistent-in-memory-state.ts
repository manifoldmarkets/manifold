import { safeJsonParse } from 'common/util/json'
import { useEffect, useRef, useState } from 'react'
import { useEvent } from 'client-common/hooks/use-event'
import { useSafeLayoutEffect } from 'client-common/hooks/use-safe-layout-effect'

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

  // A local update changes only what this view shows: it stores nothing.
  const saveState = useEvent(
    (newState: T | ((prevState: T) => T), options?: { local?: boolean }) => {
      setState((prevState) => {
        const updatedState = isFunction(newState)
          ? newState(prevState)
          : newState
        if (!options?.local) store[key] = JSON.stringify(updatedState)
        return updatedState
      })
    }
  )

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
 * view's own not yet rendered. As usePersistentInMemoryState, each update
 * stores what the view shows (unless local), whatever another view of the
 * key stored since. */
export const useKeyedPersistentInMemoryState = <T>(
  initialValue: T,
  key: string,
  onRestore?: () => void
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
  // What the view last committed: it still shows that after a render React
  // dropped (see saveState).
  const committed = useRef(current)
  useSafeLayoutEffect(() => {
    committed.current = current
  })

  // Another view of the key can store to it after this render read it, e.g.
  // between this view's commit and its effects: the state is taken from the
  // store again once effects run, as usePersistentInMemoryState takes it.
  // Unless the view has updated since that render (e.g. a cancel's reply it
  // applied alone): it keeps what it shows, which the store doesn't hold.
  useEffect(() => {
    if (store[key] === undefined || store[key] === current.raw) return
    onRestore?.()
    setState((prev) =>
      prev !== current ||
      prev.key !== key ||
      store[key] === undefined ||
      store[key] === prev.raw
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
      setState((prev) => {
        // A base for another key (e.g. left by a render React dropped): the
        // update starts from what the view last committed for its key, as it
        // still shows that (including what it took alone), or else from
        // what's stored under its key.
        const base =
          prev.key === key
            ? prev
            : committed.current.key === key
            ? committed.current
            : undefined
        const fromStore = !base
        const prevState = base ? base.value : stored().value
        const updatedState =
          typeof newState === 'function'
            ? (newState as (prevState: T, fromStore: boolean) => T)(
                prevState,
                fromStore
              )
            : newState
        // Unchanged, nothing is stored or rendered again.
        if (base && Object.is(updatedState, prevState)) return base
        // Local, it keeps the stored JSON it started from: nothing is stored
        // (or serialized).
        if (options?.local)
          return {
            key,
            value: updatedState,
            raw: base ? base.raw : (store[key] as string | undefined),
          }
        const next = JSON.stringify(updatedState)
        store[key] = next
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
