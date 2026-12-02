import Router, { useRouter } from 'next/router'
import { useEffect, useRef, useState } from 'react'

/** What the game board shows: every game, or only live, liked or bet ones. */
export type BoardShow = 'all' | 'live' | 'liked' | 'mine'
export type BoardSort = 'time' | 'volume'

/**
 * A sports tab's filters, kept in the URL (`day`, `sort`, `show`, `q`) so a
 * shared link opens the same view and Back restores it.
 */
export type BoardQuery = {
  /** A local date, YYYY-MM-DD, or 'all'. */
  day: string
  sort: BoardSort
  show: BoardShow
  /** The search text. */
  q: string
}

export const BOARD_DEFAULTS: BoardQuery = {
  day: 'all',
  sort: 'time',
  show: 'all',
  q: '',
}

const KEYS = ['day', 'sort', 'show', 'q'] as const
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
export const MAX_BOARD_QUERY = 100

type QueryValue = string | string[] | undefined
const first = (value: QueryValue) => (Array.isArray(value) ? value[0] : value)

/** Reads the filters from a URL query; anything unknown is the default. */
export function parseBoardQuery(
  query: Readonly<Record<string, QueryValue>>
): BoardQuery {
  const day = first(query.day)
  const sort = first(query.sort)
  const show = first(query.show)
  const q = first(query.q)
  return {
    day: day && DAY_RE.test(day) ? day : BOARD_DEFAULTS.day,
    sort: sort === 'volume' ? 'volume' : BOARD_DEFAULTS.sort,
    show:
      show === 'live' || show === 'liked' || show === 'mine'
        ? show
        : BOARD_DEFAULTS.show,
    q: typeof q === 'string' ? q.slice(0, MAX_BOARD_QUERY) : BOARD_DEFAULTS.q,
  }
}

/**
 * The URL `asPath` with the filters in `patch` set. A default (or blank
 * search) leaves its parameter out; the rest of the URL, its other parameters
 * and its anchor, stay as they are.
 */
export function boardHref(asPath: string, patch: Partial<BoardQuery>): string {
  const hashAt = asPath.indexOf('#')
  const hash = hashAt < 0 ? '' : asPath.slice(hashAt)
  const url = new URL(
    hashAt < 0 ? asPath : asPath.slice(0, hashAt),
    'http://localhost'
  )
  for (const key of KEYS) {
    if (!(key in patch)) continue
    const raw = patch[key]
    const value =
      key === 'q' ? (raw ?? '').trim().slice(0, MAX_BOARD_QUERY) : raw
    if (!value || value === BOARD_DEFAULTS[key]) url.searchParams.delete(key)
    else url.searchParams.set(key, value)
  }
  const search = url.searchParams.toString()
  return url.pathname + (search ? '?' + search : '') + hash
}

/**
 * The tab's filters from the URL, and a setter that writes them back with a
 * shallow replace: no new history entry, no refetch, no scroll.
 */
export function useBoardQuery() {
  const router = useRouter()
  const state = parseBoardQuery(router.isReady ? router.query : {})
  const update = (patch: Partial<BoardQuery>) => {
    if (!router.isReady) return
    // The router singleton's path is current even when this runs late (the
    // search's debounce): another filter may have changed it since.
    const current = Router.asPath
    const href = boardHref(current, patch)
    if (href !== current)
      void Router.replace(href, undefined, { shallow: true, scroll: false })
  }
  return { state, update, ready: router.isReady }
}

/**
 * A search box's text: it changes as it's typed, reaches the URL (`save`) a
 * moment later, and follows the URL when that changes on its own (Back, or a
 * shared link once the router is ready). Text typed ahead of the URL is kept.
 */
export function useSearchText(fromUrl: string, save: (query: string) => void) {
  const [text, setText] = useState(fromUrl)
  const pending = useRef<ReturnType<typeof setTimeout>>()
  const latestSave = useRef(save)
  latestSave.current = save
  useEffect(() => {
    if (!pending.current)
      setText((typed) => (typed.trim() === fromUrl.trim() ? typed : fromUrl))
  }, [fromUrl])
  useEffect(() => () => clearTimeout(pending.current), [])
  const onChange = (next: string) => {
    setText(next)
    clearTimeout(pending.current)
    pending.current = setTimeout(() => {
      pending.current = undefined
      latestSave.current(next)
    }, 300)
  }
  return [text, onChange] as const
}
