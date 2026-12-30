import { useRouter } from 'next/router'
import { useEffect, useRef, useState } from 'react'
import { pickBy, debounce, mapValues } from 'lodash'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'

type UrlParams = Record<string, string | undefined>

// for updating multiple query params
export const usePersistentQueriesState = <T extends UrlParams>(
  defaultValue: T,
  persistPrefix: string
): [T, (newState: Partial<T>) => void, boolean] => {
  const [state, setState] = usePersistentInMemoryState(
    defaultValue,
    `${persistPrefix}-queries-state`
  )

  const router = useRouter()
  const [ready, setReady] = useState(false)

  // On page load, initialize the state to the current query params once.
  useEffect(() => {
    if (router.isReady) {
      setState({
        ...defaultValue,
        ...mapValues(router.query, (v) =>
          typeof v === 'string' ? decodeURIComponent(v) : v
        ),
      })
      setReady(true)
    }
  }, [router.isReady])

  // Changes that router.query doesn't have yet.
  const unsaved = useRef<Partial<T>>({})

  // Made once, so that a burst of changes shares one timer.
  const [replaceRoute] = useState(() =>
    debounce(async (url: string) => {
      const saving = unsaved.current
      await router.replace(url, undefined, { shallow: true })
      unsaved.current = pickBy(
        unsaved.current,
        (value, key) => value !== saving[key]
      ) as Partial<T>
    }, 200)
  )

  const updateState = (update: Partial<T>) => {
    unsaved.current = { ...unsaved.current, ...update }
    // Include current query because it might have been updated by another component.
    const newState = { ...state, ...router.query, ...unsaved.current } as T
    setState(newState)
    const query = pickBy(newState, (v) => v)
    const newQuery = Object.entries(query)
      .map(([key, val]) => `${key}=${encodeURIComponent(val!)}`)
      .join('&')
    replaceRoute(router.pathname + (newQuery ? '?' + newQuery : ''))
  }

  return [state, updateState, ready]
}

export const usePersistentQueryState = <K extends string>(
  key: K,
  defaultValue: string
): [string | undefined, (newState: string) => void] => {
  const [state, updateState] = usePersistentQueriesState(
    {
      [key]: defaultValue,
    },
    ''
  )
  return [
    state ? state[key] : undefined,
    (newState: string) => updateState({ [key]: newState }),
  ]
}
