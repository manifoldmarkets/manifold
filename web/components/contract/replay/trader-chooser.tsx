import { useEffect, useState, useMemo } from 'react'
import { get, lookupProfiles, searchTraders, type Profile } from './market'
import {
  chooseTrader,
  marketProfit,
  traderCounts,
  type ProfitRow,
} from './replay-stories'
import { num, type Tape } from './model'

export function useTrader(tape: Tape | undefined, self?: string) {
  const [picked, setPicked] = useState<string>()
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
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(7500)])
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
  const { uid, counts, self, contract, setPicked } = trader
  const [term, setTerm] = useState('')
  const [choices, setChoices] = useState<Profile[]>([])
  const [current, setCurrent] = useState<Profile>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  const [open, setOpen] = useState(false)
  const query = term.trim().replace(/^@/, '')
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
  }, [counts, uid, query, contract])
  const name =
    uid === self
      ? username
      : current?.id === uid
      ? current?.username
      : undefined
  const pick = (id: string, user?: Profile) => {
    if (user) setCurrent(user)
    setPicked(id)
    setTerm('')
    setOpen(false)
  }
  if (!uid) return <div className="text-ink-600 text-xs">Finding traders…</div>
  return (
    <div
      className="border-ink-200 space-y-2 rounded-lg border p-3"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false)
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate font-semibold">
          {name ? '@' + name : pending ? 'Loading trader…' : 'Trader'}
          {uid === self ? ' · You' : ''}
        </span>
        <span className="text-ink-600 shrink-0 text-xs">
          {num(counts.get(uid)!)} {counts.get(uid) === 1 ? 'trade' : 'trades'}
        </span>
        {self && counts.has(self) && uid !== self && (
          <button
            type="button"
            className="text-primary-600 text-xs"
            onClick={() => pick(self)}
          >
            Use my trades
          </button>
        )}
      </div>
      <input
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
        placeholder="Search traders on this market"
        aria-label="Search traders on this market"
        className="border-ink-300 bg-canvas-0 w-full rounded-md border px-3 py-2 text-sm"
      />
      {open && (
        <div className="space-y-1">
          {pending || error || !choices.length ? (
            <p role="status" className="text-ink-600 text-xs">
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
                className="hover:bg-canvas-100 flex w-full items-center justify-between gap-2 rounded-md p-1.5 text-left"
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
      {!open && (
        <div className="text-ink-600 flex items-center justify-between gap-2 text-xs">
          {!trader.pending && trader.profit == null
            ? 'Market profit unavailable. The replay still shows positions.'
            : 'Follows trades across the full market.'}
          {viewSwitch && (
            <button
              type="button"
              className="text-primary-600 shrink-0 font-medium"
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
