import type { BdlLeagueKey } from 'common/bdl/leagues'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { AdminBdlPolling } from './admin-bdl-polling'
import Link from 'next/link'
import { useState } from 'react'
import toast from 'react-hot-toast'

import { ENV } from 'common/envs/constants'
import { SPORT_LEAGUE_LABEL, SPORTS_CALENDAR } from 'common/sports-calendar'
import {
  BDL_LIVE_INTERVALS,
  creditsPerDay,
  FINALS_INTERVALS,
  LIVE_INTERVALS,
  OddsApiUsageSummary,
  pollingTarget,
  ScorePollingPanel,
} from 'common/sports-score-polling'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { api } from 'web/lib/api/api'

/** Saves waiting on the API, by target, with the value asked for. */
type Pending = Record<string, number | null>

// How often the resolver asks The Odds API for scores, and what it spends.
// Changes apply on the scheduler's next 10-second tick.
export function AdminScorePolling({
  provider,
  league,
  onPendingChange,
}: {
  onPendingChange?: (delta: 1 | -1) => void
  league?: BdlLeagueKey
  provider?: 'bdl' | 'other'
}) {
  const { data, error, refresh } = useAPIGetter(
    'admin-sports-score-polling',
    {}
  )
  // Each setting saves on its own: while one is in flight its select shows
  // the value asked for and is disabled, and the others still work. A select
  // stays disabled until its own save lands, so two saves on one target
  // can't overtake each other.
  const [pending, setPending] = useState<Pending>({})

  const save = async (target: string, intervalSeconds: number | null) => {
    onPendingChange?.(1)
    setPending((p) => ({ ...p, [target]: intervalSeconds }))
    try {
      await api('admin-sports-set-score-polling', { target, intervalSeconds })
      await refresh()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setPending(({ [target]: _done, ...rest }) => rest)
      onPendingChange?.(-1)
    }
  }

  const bdlPanel = provider !== 'other' && isSportsBdlEnabled() && (
    <AdminBdlPolling
      selectedLeague={league}
      showPhases={provider !== 'bdl'}
      leagues={data?.leagues}
      pending={pending}
      save={save}
    />
  )
  if (provider === 'bdl')
    return (
      <Col className="gap-3">
        {bdlPanel}
        {data && (
          <GamesNow
            data={{
              ...data,
              games: data.games.filter((g) =>
                league
                  ? g.leagueKey === league
                  : g.leagueKey && g.leagueKey !== 'f1'
              ),
            }}
            pending={pending}
            save={save}
          />
        )}
      </Col>
    )
  if (!data && !isSportsBdlEnabled()) return <LoadingIndicator />
  if (!data)
    return (
      <Col className="gap-4">
        {bdlPanel}
        {error ? (
          <p>Score polling settings unavailable.</p>
        ) : (
          <LoadingIndicator />
        )}
      </Col>
    )

  return (
    <Col className="gap-6">
      {bdlPanel}
      <Credits usage={data.usage} />
      <Col className="gap-1">
        <label className="text-ink-800 flex items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            checked={
              pollingTarget.adaptive in pending
                ? pending[pollingTarget.adaptive] === 1
                : data.adaptive ?? false
            }
            disabled={pollingTarget.adaptive in pending}
            onChange={(e) =>
              save(pollingTarget.adaptive, e.target.checked ? 1 : 0)
            }
          />
          Adaptive score polling
        </label>
        <span className="text-ink-500 text-xs">
          Per league: 2 minutes for one game, 1 minute for 2–3, 30 seconds for
          4+. Applies to default settings only; explicit sport and game settings
          win. Budget 30–120 credits per active league-hour, plus finals checks.
        </span>
        {ENV !== 'PROD' && (
          <span className="text-ink-500 text-xs">
            Dev defaults to live scores off. Adaptive mode keeps that default;
            choose a positive sport or game interval to test polling.
          </span>
        )}
      </Col>
      <LiveBySport data={data} pending={pending} save={save} />
      <Row className="flex-wrap items-center gap-2 text-sm">
        <span className="text-ink-800 font-medium">Check for finals every</span>
        <IntervalSelect
          label="Finals check interval"
          options={FINALS_INTERVALS}
          value={
            pollingTarget.finals in pending
              ? pending[pollingTarget.finals] ?? data.finals.intervalSeconds
              : data.finals.intervalSeconds
          }
          disabled={pollingTarget.finals in pending}
          onChange={(v) => save(pollingTarget.finals, v)}
        />
        <span className="text-ink-500 text-xs">
          from when a game is due to end (2 credits a check), so games resolve
          with live scores off. Every 30 minutes once a game is 3 hours overdue.
        </span>
      </Row>
      <GamesNow
        data={
          provider === 'other'
            ? {
                ...data,
                games: data.games.filter(
                  (g) => !g.leagueKey || g.leagueKey === 'f1'
                ),
              }
            : data
        }
        pending={pending}
        save={save}
      />
    </Col>
  )
}

function Credits(props: { usage: OddsApiUsageSummary }) {
  const { usage } = props
  const spend = creditsPerDay(usage.byDay, Date.now())
  const max = Math.max(1, ...usage.byDay.map((d) => d.credits))
  return (
    <Col className="border-ink-200 gap-2 rounded-lg border p-3">
      <span className="text-ink-800 text-sm font-medium">
        The Odds API credits
      </span>
      {usage.remaining === null ? (
        <span className="text-ink-500 text-sm">
          No calls recorded yet. Usage appears after the next odds or scores
          call.
        </span>
      ) : (
        <>
          <span className="text-ink-900 text-sm">
            <strong>{usage.remaining.toLocaleString()}</strong> left
            {usage.used !== null &&
              ` · ${usage.used.toLocaleString()} used this period`}
            {usage.asOf && (
              <span className="text-ink-500">
                {' '}
                · as of {new Date(usage.asOf).toLocaleString()}
              </span>
            )}
          </span>
          <span className="text-ink-600 text-xs">
            {spendSummary(spend, usage.remaining)}
          </span>
        </>
      )}
      {usage.byDay.length > 0 && (
        <Row className="h-10 items-end gap-0.5" aria-label="Credits per day">
          {usage.byDay.map((d) => (
            <div
              key={d.day}
              title={`${d.day}: ${d.credits} credits`}
              className="bg-primary-300 w-3 rounded-sm"
              style={{ height: `${Math.max(4, (d.credits / max) * 100)}%` }}
            />
          ))}
        </Row>
      )}
      {usage.bySport.length > 0 && (
        <Col className="gap-0.5 text-xs">
          <span className="text-ink-500">Last 7 days by feed</span>
          {usage.bySport.map((s) => (
            <Row key={s.sportKey} className="gap-2">
              <span className="text-ink-800 w-56 truncate">
                {feedLabel(s.sportKey)}
              </span>
              <span className="text-ink-600 w-24">
                {s.credits.toLocaleString()} credits
              </span>
              <span className="text-ink-400">
                {s.calls.toLocaleString()} calls
              </span>
            </Row>
          ))}
        </Col>
      )}
    </Col>
  )
}

// "Last 3 days: about 120 a day, so the rest lasts about 150 days at that
// rate. 40 so far today." Today is a partial day, so it's never averaged.
function spendSummary(
  spend: ReturnType<typeof creditsPerDay>,
  remaining: number
) {
  const { perDay, days, today } = spend
  const todayNote = today > 0 ? ` ${today.toLocaleString()} so far today.` : ''
  if (days === 0) {
    return today > 0
      ? `${today.toLocaleString()} so far today; a daily rate needs a full day.`
      : 'Nothing spent in the last 7 days.'
  }
  const span = days === 1 ? 'Yesterday' : `Last ${days} days`
  if (perDay === 0) return `${span}: nothing spent.${todayNote}`
  return `${span}: about ${Math.round(
    perDay
  ).toLocaleString()} a day, so the rest lasts about ${Math.floor(
    remaining / perDay
  )} days at that rate.${todayNote}`
}

function LiveBySport(props: {
  data: ScorePollingPanel
  pending: Pending
  save: (target: string, intervalSeconds: number | null) => void
}) {
  const { data, pending, save } = props
  return (
    <Col className="gap-1">
      <span className="text-ink-800 text-sm font-medium">
        Live scores by sport
      </span>
      <span className="text-ink-500 text-xs">
        One call covers every game of a league that&apos;s on, so the cost is
        per league per hour of play, not per game. The provider updates scores
        about every 30 seconds.
        {ENV !== 'PROD' && ' On dev, live scores default to off.'}
      </span>
      {data.sports.map((s) => {
        const target = pollingTarget.sport(s.sport)
        return (
          <Row key={s.sport} className="items-center gap-3 py-1 text-sm">
            <span className="text-ink-900 w-36">
              {SPORT_LEAGUE_LABEL[s.sport]}
            </span>
            <IntervalSelect
              label={`${SPORT_LEAGUE_LABEL[s.sport]} live score interval`}
              options={LIVE_INTERVALS}
              value={
                target in pending
                  ? pending[target] ?? s.intervalSeconds
                  : s.intervalSeconds
              }
              disabled={target in pending}
              onChange={(v) => save(target, v)}
            />
            <span className="text-ink-500 text-xs">
              {data.adaptive && s.isDefault && s.intervalSeconds > 0
                ? 'Adaptive · 30–120 credits per active league-hour'
                : creditsPerHour(s.intervalSeconds)}
              {s.isDefault && ' · default'}
            </span>
            {!s.isDefault && (
              <button
                type="button"
                className="text-primary-600 text-xs hover:underline"
                disabled={target in pending}
                onClick={() => save(target, null)}
              >
                Use default
              </button>
            )}
          </Row>
        )
      })}
    </Col>
  )
}

function GamesNow(props: {
  data: ScorePollingPanel
  pending: Pending
  save: (target: string, intervalSeconds: number | null) => void
}) {
  const { data, pending, save } = props
  const sportSeconds = Object.fromEntries(
    data.sports.map((s) => [s.sport, s.intervalSeconds])
  )
  return (
    <Col className="gap-1">
      <span className="text-ink-800 text-sm font-medium">
        Games on now or in the next 12 hours
      </span>
      <span className="text-ink-500 text-xs">
        {isSportsBdlEnabled()
          ? 'Override the live score interval for one game.'
          : 'Speed up one big game without changing its sport. It costs the same as changing the whole league, but only while that game is on.'}
      </span>
      {data.games.length === 0 && (
        <span className="text-ink-500 text-sm">No games in that window.</span>
      )}
      {data.games.map((g) => {
        const target = pollingTarget.game(g.contractId)
        const league = g.leagueKey
          ? data.leagues?.find((row) => row.leagueKey === g.leagueKey)
          : undefined
        const follows = g.leagueKey
          ? league?.intervalSeconds
          : g.sport
          ? sportSeconds[g.sport]
          : undefined
        const override = target in pending ? pending[target] : g.overrideSeconds
        return (
          <Row
            key={g.contractId}
            className="flex-wrap items-center gap-x-3 gap-y-1 py-1 text-sm"
          >
            <span className="text-ink-500 w-24 text-xs">
              {g.startTime <= Date.now()
                ? 'Started'
                : new Date(g.startTime).toLocaleTimeString([], {
                    hour: 'numeric',
                    minute: '2-digit',
                  })}
            </span>
            <Link
              href={`/ManifoldSports/${g.slug}`}
              className="text-ink-900 hover:text-primary-700 min-w-0 flex-1 truncate"
            >
              {g.question}
              {g.leagueKey && (
                <span className="text-ink-600 ml-1 text-xs">BDL</span>
              )}
            </Link>
            <select
              aria-label={`Live score interval for ${g.question}`}
              className="border-ink-300 bg-canvas-0 rounded border px-2 py-1 text-sm"
              value={override ?? ''}
              disabled={target in pending}
              onChange={(e) =>
                save(
                  target,
                  e.target.value === '' ? null : Number(e.target.value)
                )
              }
            >
              <option value="">
                {g.leagueKey ? 'Same as BDL league' : 'Same as sport'}
                {follows !== undefined
                  ? ` (${league?.isDefault ? 'Auto, ' : ''}${intervalLabel(
                      follows
                    )})`
                  : ''}
              </option>
              {(g.leagueKey ? BDL_LIVE_INTERVALS : LIVE_INTERVALS).map((i) => (
                <option key={i} value={i}>
                  {intervalLabel(i)}
                </option>
              ))}
            </select>
          </Row>
        )
      })}
    </Col>
  )
}

function IntervalSelect(props: {
  label: string
  options: readonly number[]
  value: number
  disabled: boolean
  onChange: (value: number) => void
}) {
  const { label, options, value, disabled, onChange } = props
  return (
    <select
      aria-label={label}
      className="border-ink-300 bg-canvas-0 rounded border px-2 py-1 text-sm"
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(Number(e.target.value))}
    >
      {options.map((i) => (
        <option key={i} value={i}>
          {intervalLabel(i)}
        </option>
      ))}
    </select>
  )
}

const intervalLabel = (seconds: number) =>
  seconds === 0 ? 'Off' : seconds < 60 ? `${seconds} s` : `${seconds / 60} min`

// A live poll costs 1 credit; once a game is due to end it costs 2.
const creditsPerHour = (seconds: number) =>
  seconds === 0
    ? 'Finals only'
    : `≈${Math.round(3600 / seconds)} credits an hour while a game is on`

// "soccer_epl" → "English Premier League (soccer_epl)".
const feedLabel = (sportKey: string) => {
  const entry = SPORTS_CALENDAR.find((e) => e.oddsKey === sportKey)
  const name = entry?.competition.replace(/\s+\d{4}([–-]\d{2,4})?$/, '')
  return name ? `${name} (${sportKey})` : sportKey
}
