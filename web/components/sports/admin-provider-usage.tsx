import clsx from 'clsx'
import { useEffect, useRef } from 'react'

import { BDL_KEY_REQUESTS_PER_MINUTE } from 'common/bdl/constants'
import { BDL_LEAGUES, isBdlLeagueKey } from 'common/bdl/leagues'
import type {
  ProviderPeakMinute,
  ProviderProcessRole,
  ProviderRequestCounts,
  SportsProviderUsage,
} from 'common/sports-provider-usage'
import { useEvent } from 'client-common/hooks/use-event'
import { InfoTooltip } from 'web/components/widgets/info-tooltip'
import { Table } from 'web/components/widgets/table'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useIsPageVisible } from 'web/hooks/use-page-visible'

const REFRESH_MS = 30_000
// A minute at this share of the limit or more is drawn as a warning.
const NEAR_LIMIT = 0.8

// How close BALLDONTLIE use is to the key's per-minute limit, and what's
// using it. Top of the BALLDONTLIE tab on /admin/sports.
export function AdminProviderUsage() {
  const { data, error, refresh, loading } = useAPIGetter(
    'admin-sports-provider-usage',
    {}
  )
  // A newer refresh drops an older one's response, so a slow read must finish
  // before the timer asks again.
  const reload = useEvent(() => {
    if (!loading) void refresh()
  })
  const visible = useIsPageVisible()
  const wasVisible = useRef(visible)
  useEffect(() => {
    // Catch up on returning to the tab, then keep refreshing while it's shown.
    if (visible && !wasVisible.current) reload()
    wasVisible.current = visible
    if (!visible) return
    const timer = setInterval(reload, REFRESH_MS)
    return () => clearInterval(timer)
  }, [visible, reload])

  return (
    <section
      aria-label="BALLDONTLIE request usage"
      className="border-ink-200 bg-canvas-0 min-w-0 space-y-4 rounded-lg border p-3 text-sm sm:p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-ink-900 font-semibold">
          BALLDONTLIE requests{' '}
          <InfoTooltip
            text={`This environment's calls to BALLDONTLIE; the key allows ${BDL_KEY_REQUESTS_PER_MINUTE} a minute.`}
            size="sm"
          />
        </h3>
        <div className="text-ink-500 flex items-center gap-3 text-xs">
          {data && <span>Updated {clock(data.asOf)}</span>}
          <button
            type="button"
            className="text-primary-700 min-h-[40px] underline disabled:opacity-50"
            disabled={loading}
            onClick={reload}
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>
      {error && (
        <p className="text-ink-700" role="status">
          {data ? 'Could not refresh usage.' : 'Request usage unavailable.'}
        </p>
      )}
      {data ? (
        <UsageBody usage={data} />
      ) : (
        !error && <p className="text-ink-600">Loading request usage…</p>
      )}
    </section>
  )
}

function UsageBody(props: { usage: SportsProviderUsage }) {
  const { usage } = props
  const limit = usage.limitPerMinute
  return (
    <>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <Stat
          label="Last minute"
          value={usage.lastMinute.requests}
          limit={limit}
          note={`${usage.thisMinute.requests.toLocaleString()} so far this minute`}
        />
        <Stat
          label="Peak minute today"
          value={usage.today.peak.requests}
          limit={limit}
          note={peakNote(usage.today.peak, usage.week.peak)}
        />
        <Stat
          label="Today (UTC)"
          value={usage.today.requests}
          note={`${usage.week.requests.toLocaleString()} in 7 days`}
        />
        <Stat
          label="HTTP 429 today"
          value={usage.today.throttled}
          alert={usage.today.throttled > 0}
          note={`${usage.today.failed.toLocaleString()} other failures · ${
            usage.week.throttled
          } 429s in 7 days`}
        />
      </div>
      <p className="text-ink-600 text-xs">
        Limit {limit.toLocaleString()} a minute
        {usage.limitObserved
          ? ' (from BALLDONTLIE’s x-ratelimit-limit header).'
          : ' (assumed: no response has reported it yet).'}{' '}
        {usage.remaining
          ? `BALLDONTLIE reported ${usage.remaining.value.toLocaleString()} left at ${clock(
              usage.remaining.at
            )}. That count is for the whole key, so it includes any other environment sharing it; the counts here are this environment’s only.`
          : 'The counts here are this environment’s only; another environment sharing the key is not included.'}
      </p>
      <BarStrip
        title="Last 60 minutes"
        bars={usage.minutes.map((m, i) => ({
          key: m.minute,
          counts: m,
          partial: i === usage.minutes.length - 1,
          label: `${clock(m.minute)}: ${m.requests} requests${extra(m)}`,
        }))}
        nearLimit={(c) => c.requests >= NEAR_LIMIT * limit}
        caption={(max) =>
          `busiest ${max.toLocaleString()} a minute (${share(max, limit)})`
        }
        start="60 min ago"
        end="now"
      />
      <BarStrip
        title="Last 14 days (UTC)"
        bars={usage.days.map((d, i) => ({
          key: d.day,
          counts: d,
          partial: i === usage.days.length - 1,
          label: `${d.day}: ${d.requests.toLocaleString()} requests${extra(d)}${
            d.peak.at === null
              ? ''
              : `, peak ${d.peak.requests} a minute at ${clock(d.peak.at)}`
          }`,
        }))}
        nearLimit={(_, i) => usage.days[i].peak.requests >= NEAR_LIMIT * limit}
        caption={(max) => `busiest day ${max.toLocaleString()}`}
        start={usage.days[0]?.day ?? ''}
        end="today"
      />
      <div className="grid gap-4 lg:grid-cols-2">
        <SplitTable
          title="By league"
          rows={usage.byLeague.map((r) => ({
            name: isBdlLeagueKey(r.league)
              ? BDL_LEAGUES[r.league].label
              : r.league,
            ...r,
          }))}
        />
        <SplitTable
          title="By process"
          rows={usage.byRole.map((r) => ({
            name: ROLE_LABELS[r.role] ?? r.role,
            ...r,
          }))}
        />
      </div>
    </>
  )
}

function Stat(props: {
  label: string
  value: number
  limit?: number
  note: string
  alert?: boolean
}) {
  const { label, value, limit, note, alert } = props
  const near = limit !== undefined && value >= NEAR_LIMIT * limit
  return (
    <div className="bg-canvas-50 border-ink-200 min-w-0 rounded-md border p-2">
      <div className="text-ink-600 text-xs">{label}</div>
      <div
        className={clsx(
          'text-lg font-semibold tabular-nums',
          alert || near ? 'text-scarlet-600' : 'text-ink-900'
        )}
      >
        {value.toLocaleString()}
        {limit !== undefined && (
          <span className="text-ink-500 text-sm font-normal">
            {' '}
            / {limit.toLocaleString()} · {share(value, limit)}
          </span>
        )}
      </div>
      <div className="text-ink-500 truncate text-xs" title={note}>
        {note}
      </div>
    </div>
  )
}

type Bar = {
  key: string | number
  counts: ProviderRequestCounts
  partial: boolean
  label: string
}

function BarStrip(props: {
  title: string
  bars: Bar[]
  nearLimit: (counts: ProviderRequestCounts, index: number) => boolean
  caption: (max: number) => string
  start: string
  end: string
}) {
  const { title, bars, nearLimit, caption, start, end } = props
  const max = Math.max(0, ...bars.map((b) => b.counts.requests))
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h4 className="text-ink-800 text-xs font-medium">{title}</h4>
        <span className="text-ink-500 text-xs">{caption(max)}</span>
      </div>
      <div
        className="bg-canvas-50 flex h-16 items-end gap-px rounded-sm"
        role="img"
        aria-label={`${title}: ${caption(max)}`}
      >
        {bars.map((bar, i) => {
          const warn = bar.counts.throttled > 0 || nearLimit(bar.counts, i)
          return (
            <div
              key={bar.key}
              title={bar.label}
              className={clsx(
                'min-w-0 flex-1 rounded-t-sm',
                bar.counts.requests === 0
                  ? 'bg-ink-200'
                  : warn
                  ? 'bg-scarlet-500'
                  : 'bg-primary-400',
                bar.partial && 'opacity-60'
              )}
              style={{
                height:
                  bar.counts.requests === 0
                    ? '2px'
                    : `${Math.max(4, (bar.counts.requests / max) * 100)}%`,
              }}
            />
          )
        })}
      </div>
      <div className="text-ink-500 flex justify-between text-xs">
        <span>{start}</span>
        <span>{end}</span>
      </div>
    </div>
  )
}

function SplitTable(props: {
  title: string
  rows: {
    name: string
    today: ProviderRequestCounts
    week: ProviderRequestCounts
  }[]
}) {
  const { title, rows } = props
  return (
    <div className="min-w-0">
      <h4 className="text-ink-800 mb-1 text-xs font-medium">{title}</h4>
      {rows.length === 0 ? (
        <p className="text-ink-500 text-xs">No requests in the last 7 days.</p>
      ) : (
        <div className="overflow-x-auto">
          <Table className="[&_td]:py-1.5 [&_th]:py-1.5">
            <thead>
              <tr>
                <th>{title.replace('By ', '')}</th>
                <th className="text-right">Today</th>
                <th className="text-right">7 days</th>
                <th className="text-right">429s (7 days)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.name}>
                  <td className="text-ink-900">{r.name}</td>
                  <td className="text-right tabular-nums">
                    {r.today.requests.toLocaleString()}
                  </td>
                  <td className="text-right tabular-nums">
                    {r.week.requests.toLocaleString()}
                  </td>
                  <td
                    className={clsx(
                      'text-right tabular-nums',
                      r.week.throttled > 0 && 'text-scarlet-600 font-semibold'
                    )}
                  >
                    {r.week.throttled.toLocaleString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  )
}

const ROLE_LABELS: Record<ProviderProcessRole, string> = {
  scheduler: 'Scheduler jobs',
  api: 'API',
  dev: 'Dev (all processes)',
  recorder: 'Recorder',
  codex: 'Fixture replay',
}

const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

const share = (value: number, limit: number) =>
  `${Math.round((100 * value) / Math.max(1, limit))}%`

const extra = (c: ProviderRequestCounts) =>
  (c.throttled ? `, ${c.throttled} × 429` : '') +
  (c.failed ? `, ${c.failed} failed` : '')

// "at 7:42 PM · 7 days: 58 on 11/28"
const peakNote = (today: ProviderPeakMinute, week: ProviderPeakMinute) => {
  const at = today.at === null ? 'none yet' : `at ${clock(today.at)}`
  const weekAt =
    week.at === null
      ? ''
      : ` on ${new Date(week.at).toLocaleDateString([], {
          month: 'numeric',
          day: 'numeric',
        })}`
  return `${at} · 7 days: ${week.requests.toLocaleString()}${weekAt}`
}
