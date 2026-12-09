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
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
export const MAX_BOARD_QUERY = 100

type QueryValue = string | string[] | undefined
const first = (value: QueryValue) => (Array.isArray(value) ? value[0] : value)

/** A real calendar date in YYYY-MM-DD: not 2026-02-31. */
const isCalendarDay = (day: string) => {
  const match = DAY_RE.exec(day)
  if (!match) return false
  const [y, m, d] = match.slice(1).map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  )
}

/** Reads the filters from a URL query; anything unknown is the default. */
export function parseBoardQuery(
  query: Readonly<Record<string, QueryValue>>
): BoardQuery {
  const day = first(query.day)
  const sort = first(query.sort)
  const show = first(query.show)
  const q = first(query.q)
  return {
    day: day && isCalendarDay(day) ? day : BOARD_DEFAULTS.day,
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

// The URL the last replace asked for, until the router has it: a second
// filter set in the meantime builds on it rather than on the URL it's
// replacing (or it would undo the first).
let requested: string | undefined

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
    const current = requested ?? Router.asPath
    const href = boardHref(current, patch)
    if (href === current) return
    requested = href
    void Router.replace(href, undefined, { shallow: true, scroll: false })
      .catch(() => undefined)
      .finally(() => {
        if (requested === href) requested = undefined
      })
  }
  return { state, update, ready: router.isReady }
}

/** The search text as the URL keeps it (boardHref). */
const asSaved = (query: string) => query.trim().slice(0, MAX_BOARD_QUERY)

/**
 * A search box's text: it changes as it's typed and reaches the URL (`save`)
 * a moment later. When the URL changes on its own (Back, or a shared link
 * once the router is ready), the box follows it and drops what was about to
 * be saved; the URL catching up with the box's own save changes nothing.
 */
export function useSearchText(fromUrl: string, save: (query: string) => void) {
  const [text, setText] = useState(fromUrl)
  const pending = useRef<ReturnType<typeof setTimeout>>()
  const lastSaved = useRef(fromUrl)
  const latestSave = useRef(save)
  latestSave.current = save
  useEffect(() => {
    if (fromUrl === lastSaved.current) return
    lastSaved.current = fromUrl
    clearTimeout(pending.current)
    pending.current = undefined
    setText(fromUrl)
  }, [fromUrl])
  useEffect(() => () => clearTimeout(pending.current), [])
  const onChange = (next: string) => {
    setText(next)
    clearTimeout(pending.current)
    pending.current = setTimeout(() => {
      pending.current = undefined
      lastSaved.current = asSaved(next)
      latestSave.current(next)
    }, 300)
  }
  return [text, onChange] as const
}
