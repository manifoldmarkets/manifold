import { SearchIcon } from '@heroicons/react/outline'
import { useEffect, useState, useMemo, useId, useRef } from 'react'
import { get, lookupProfiles, searchTraders, type Profile } from './market'
import {
  chooseTrader,
  marketProfit,
  traderCounts,
  type ProfitRow,
} from './replay-stories'
import { num, type Tape } from './model'
import { replaySignal } from './requests'

export function useTrader(tape: Tape | undefined, self?: string) {
  const [picked, setPicked] = useState<string>()
  const [current, setCurrent] = useState<Profile>()
  const counts = useMemo(() => traderCounts(tape?.trades ?? []), [tape])
  const uid = chooseTrader(counts, self, picked)
  const contract = tape?.market.id
  const [metric, setMetric] = useState<{
    id: string
    contract: string
    profit?: number
  }>()
  useEffect(() => {
    if (!uid || !contract) return
    const ctrl = new AbortController()
    const signal = replaySignal(ctrl.signal, 7500)
    get<ProfitRow[]>(
      'market/' +
        encodeURIComponent(contract) +
        '/positions?userId=' +
        encodeURIComponent(uid),
      signal
    )
      .then((rows) => marketProfit(rows, contract, uid))
      .catch(() => undefined)
      .then((profit) => {
        if (!ctrl.signal.aborted) setMetric({ id: uid, contract, profit })
      })
    return () => ctrl.abort()
  }, [contract, uid])
  const loaded = metric && metric.id === uid && metric.contract === contract
  return {
    counts,
    uid,
    setPicked,
    current,
    setCurrent,
    self,
    contract,
    profit: loaded ? metric.profit : undefined,
    pending: !!uid && !loaded,
  }
}

export function TraderChooser({
  trader,
  username,
  viewSwitch,
}: {
  trader: ReturnType<typeof useTrader>
  username?: string
  viewSwitch?: () => void
}) {
  const { uid, counts, self, contract, setPicked, current, setCurrent } = trader
  const description = useId()
  const search = useRef<HTMLInputElement>(null)
  const [term, setTerm] = useState('')
  const [choices, setChoices] = useState<Profile[]>([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  const [open, setOpen] = useState(false)
  const query = term.trim().replace(/^@/, '')
  // Keep the new field in view without opening the mobile keyboard.
  useEffect(() => {
    search.current?.scrollIntoView({ block: 'nearest' })
  }, [])
  useEffect(() => {
    if (!uid || !contract) return
    const ctrl = new AbortController()
    const most = Array.from(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([id]) => id)
    const ids = [...new Set([uid, ...most])]
    setError(false)
    setPending(true)
    setChoices([])
    const task = setTimeout(
      () => {
        const list = query
          ? searchTraders(contract, query, ctrl.signal)
          : lookupProfiles(ids, ctrl.signal)
        list
          .then((rows) => {
            if (ctrl.signal.aborted) return
            // Intersect with the actual tape. A metric alone is not a public trade.
            const valid = rows.filter(
              (u) => counts.has(u.id) && !u.isBannedFromPosting && u.username
            )
            const match = valid.find((u) => u.id === uid)
            if (match) setCurrent(match)
            if (!query)
              valid.sort((a, b) => counts.get(b.id)! - counts.get(a.id)!)
            else
              valid.sort(
                (a, b) =>
                  Number(b.username.toLowerCase() === query.toLowerCase()) -
                  Number(a.username.toLowerCase() === query.toLowerCase())
              )
            setChoices(valid.slice(0, 6))
          })
          .catch(() => {
            if (!ctrl.signal.aborted) setError(true)
          })
          .finally(() => {
            if (!ctrl.signal.aborted) setPending(false)
          })
      },
      query ? 230 : 0
    )
    return () => {
      ctrl.abort()
      clearTimeout(task)
    }
  }, [counts, uid, query, contract, setCurrent])
  const name =
    uid === self
      ? username
      : current?.id === uid
      ? current?.username
      : undefined
  const pick = (id: string, user?: Profile) => {
    if (user) setCurrent(user)
    setPicked(id)
    search.current?.blur()
    setTerm('')
    setOpen(false)
  }
  const chosen = uid
    ? (name ? '@' + name : pending ? 'Loading trader…' : 'Trader') +
      (uid === self ? ' · You' : '')
    : 'Finding traders…'
  const trades = uid ? counts.get(uid) ?? 0 : 0
  const count = num(trades) + (trades === 1 ? ' trade' : ' trades')
  return (
    <div
      className="relative"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          setOpen(false)
          setTerm('')
        }
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="shrink-0 font-medium">Trader</span>
        <span id={description} className="sr-only">
          {uid
            ? chosen +
              '. ' +
              count +
              '. P&L is estimated from public trades at historical odds.'
            : chosen}
        </span>
        <div className="relative w-[65%] min-w-0">
          <SearchIcon
            className="text-ink-500 pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2"
            aria-hidden
          />
          <input
            ref={search}
            type="search"
            value={term}
            onFocus={() => setOpen(true)}
            onClick={() => setOpen(true)}
            onChange={(e) => {
              setTerm(e.target.value)
              setOpen(true)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && open && !pending && choices.length) {
                e.preventDefault()
                pick(choices[0].id, choices[0])
              }
              if (e.key === 'Escape' && open) {
                e.stopPropagation()
                setOpen(false)
                setTerm('')
              }
            }}
            placeholder={open ? 'Search traders' : chosen}
            aria-label="Search traders on this market"
            aria-describedby={description}
            className={
              'border-ink-300 bg-canvas-0 h-10 w-full scroll-my-2 truncate rounded-lg border py-2 pl-8 pr-2 text-base md:text-sm ' +
              (open ? 'placeholder:text-ink-500' : 'placeholder:text-ink-900')
            }
          />
        </div>
      </div>
      {open && uid && (
        <div className="bg-canvas-0 border-ink-200 absolute inset-x-0 top-11 z-20 max-h-[min(17rem,36dvh)] space-y-1 overflow-y-auto overscroll-contain rounded-lg border p-1 shadow-lg">
          {pending || error || !choices.length ? (
            <p role="status" className="text-ink-600 p-2 text-xs">
              {pending
                ? 'Searching…'
                : error
                ? 'Search unavailable. Try again.'
                : 'No matching public trades.'}
            </p>
          ) : (
            choices.map((u) => (
              <button
                type="button"
                key={u.id}
                className="hover:bg-canvas-100 flex min-h-[40px] w-full items-center justify-between gap-2 rounded-md p-1.5 text-left"
                // WebKit blurs the search field before click without focusing
                // the button, which otherwise unmounts the list mid-tap.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(u.id, u)}
              >
                <span className="truncate">
                  @{u.username}
                  {u.name && u.name !== u.username ? ' · ' + u.name : ''}
                </span>
                <span className="text-ink-500 shrink-0 text-xs">
                  {num(counts.get(u.id)!)}{' '}
                  {counts.get(u.id) === 1 ? 'trade' : 'trades'}
                </span>
              </button>
            ))
          )}
        </div>
      )}
      {uid && (
        <div
          className={
            'text-ink-600 mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs' +
            (open ? ' invisible' : '')
          }
        >
          <span
            className="mr-auto"
            title="Estimated from public trades at historical odds"
          >
            {count} ·{' '}
            {trader.pending || trader.profit != null ? (
              <>
                <span className="hidden min-[390px]:inline">
                  P&L estimated from public trades
                </span>
                <span className="min-[390px]:hidden">Estimated P&L</span>
              </>
            ) : (
              'Estimated P&L only'
            )}
          </span>
          {self && counts.has(self) && uid !== self && (
            <button
              type="button"
              className="text-primary-600 shrink-0 py-2 font-medium md:py-1"
              onClick={() => pick(self)}
            >
              Use my trades
            </button>
          )}
          {viewSwitch && (
            <button
              type="button"
              className="text-primary-600 shrink-0 py-2 font-medium md:py-1"
              onClick={viewSwitch}
            >
              View switch
            </button>
          )}
        </div>
      )}
    </div>
  )
}
