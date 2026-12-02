import { useState } from 'react'
import { groupBy } from 'lodash'
import {
  SPORTS_DATA_PROVIDERS,
  SPORTS_DATA_PROVIDER_LABELS,
} from 'common/sports-provider'
import {
  type BdlLeagueKey,
  BDL_LEAGUES,
  BDL_LEAGUE_KEYS,
  isBdlLeagueKey,
} from 'common/bdl/leagues'
import { isMoneylineLeague } from 'common/bdl/major-leagues'
import {
  BDL_AUTO_LIVE_INTERVAL,
  BDL_LIVE_INTERVALS,
  pollingTarget,
  ScorePollingPanel,
} from 'common/sports-score-polling'
import { InfoTooltip } from 'web/components/widgets/info-tooltip'
import { useAPIGetter } from 'web/hooks/use-api-getter'

type Props = {
  selectedLeague?: BdlLeagueKey
  showPhases?: boolean
  leagues: ScorePollingPanel['leagues']
  pending: Record<string, number | null>
  save: (target: string, seconds: number | null) => Promise<void>
}

const timestamp = (value: string | null | undefined) =>
  value && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString()
    : 'Unknown'

export function AdminBdlPolling({
  leagues,
  pending,
  save,
  selectedLeague,
  showPhases = true,
}: Props) {
  const [localLeague, setKey] = useState('nba')
  const key = selectedLeague ?? localLeague
  const { data, error, refresh, loading } = useAPIGetter(
    'admin-sports-bdl-competitions',
    {}
  )
  const summary = data?.leagues?.find((row) => row.league === key)
  // Only team-game moneyline leagues read live scores. Tournaments, fights,
  // esports and F1 check results on their own schedules.
  const setting = isMoneylineLeague(key)
    ? leagues?.find((row) => row.leagueKey === key)
    : undefined
  const target = setting && pollingTarget.league(setting.leagueKey)
  const busy = target !== undefined && target in pending
  // '' is Auto: no row, so the league follows the default.
  const chosen = busy
    ? pending[target]
    : setting && !setting.isDefault
    ? setting.intervalSeconds
    : null
  const value = chosen === null || chosen === undefined ? '' : String(chosen)
  // The server's own default, read from any league still on it (not only the
  // selected one, which may be overridden), so an API that predates Auto
  // shows it as off, and one still on 15 s shows 15 s.
  const auto =
    leagues?.find((row) => row.isDefault)?.intervalSeconds ??
    BDL_AUTO_LIVE_INTERVAL
  const keys = data?.leagues?.map((row) => row.league) ?? BDL_LEAGUE_KEYS
  // API versions predating provider-neutral telemetry returned BDL rows only.
  const requestsByProvider = groupBy(
    summary?.requests,
    (row) => row.provider ?? 'bdl'
  )
  return (
    <section
      aria-label="Sports provider operations"
      className="@container border-ink-200 min-w-0 space-y-3 rounded-lg border p-3 text-sm"
    >
      <h3 className="text-ink-900 font-semibold">Sports provider operations</h3>
      <div className="flex flex-wrap items-end gap-3">
        <label
          className={
            selectedLeague ? 'hidden' : 'text-ink-700 grid min-w-0 gap-1'
          }
        >
          League
          <select
            className="bg-canvas-0 border-ink-300 min-h-[40px] max-w-full rounded border px-2"
            aria-label="League"
            disabled={!!selectedLeague}
            value={key}
            onChange={(e) => setKey(e.target.value)}
          >
            {keys.map((k) => (
              <option key={k} value={k}>
                {isBdlLeagueKey(k) ? BDL_LEAGUES[k].label : k}
              </option>
            ))}
          </select>
        </label>
        {setting && target && (
          <label className="text-ink-700 grid gap-1">
            BDL live score interval
            <select
              className="bg-canvas-0 border-ink-300 min-h-[40px] rounded border px-2"
              aria-label="BDL live score interval"
              value={value}
              disabled={busy}
              onChange={(e) =>
                void save(
                  target,
                  e.target.value === '' ? null : Number(e.target.value)
                )
              }
            >
              <option value="">Auto ({bdlSpeedLabel(auto)})</option>
              {BDL_LIVE_INTERVALS.map((seconds) => (
                <option key={seconds} value={seconds}>
                  {bdlSpeedLabel(seconds)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {setting ? (
        <p className="text-ink-600 text-xs">
          {auto === 0
            ? 'Auto leaves live scores off. '
            : `Auto reads live scores every ${auto} s while one of the league's games is on, within the request budget. `}
          The scheduler ticks every 10 s, so 10 s reads on every tick and 15 s
          about every 20 s. BALLDONTLIE refreshes scores about every 15 s. A
          game override takes precedence over its league.
        </p>
      ) : isBdlLeagueKey(key) && !isMoneylineLeague(key) ? (
        <p className="text-ink-600 text-xs">
          No live scores for this league: its results are checked on their own
          schedule.
        </p>
      ) : isBdlLeagueKey(key) ? (
        <p className="text-ink-600">BDL polling controls unavailable.</p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-ink-800 font-medium">
          League status{' '}
          <InfoTooltip
            text="The Odds counts are this league's unresolved moneylines from The Odds API."
            size="sm"
          />
        </h4>
        <button
          type="button"
          className="text-primary-700 min-h-[40px] underline"
          disabled={loading}
          onClick={() => void refresh()}
        >
          Refresh status
        </button>
      </div>
      {error && (
        <p className="text-ink-700" role="status">
          Could not refresh league status.
        </p>
      )}
      {summary ? (
        <>
          <dl className="text-ink-700 @[30rem]:grid-cols-3 grid gap-2">
            <div>
              <dt>Odds markets open for trading</dt>
              <dd className="font-semibold">{summary.openOdds ?? 'Unknown'}</dd>
            </div>
            <div>
              <dt>Closed Odds markets awaiting resolution</dt>
              <dd className="font-semibold">
                {summary.closedOdds ?? 'Unknown'}
              </dd>
            </div>
            <div>
              <dt>Vendor freshness</dt>
              <dd>Unknown</dd>
            </div>
            <div>
              <dt>Recorder status</dt>
              <dd>Unknown</dd>
            </div>
          </dl>
          {showPhases && (
            <>
              <h4 className="text-ink-800 font-medium">Competition phases</h4>
              {summary.phases?.length ? (
                <ul className="space-y-2">
                  {summary.phases.map((phase) => (
                    <li
                      key={
                        phase.provider +
                        '/' +
                        phase.competitionId +
                        '/' +
                        phase.phase
                      }
                      className="text-ink-700"
                    >
                      <span className="font-medium">
                        {phase.competition} · {phase.phase}
                      </span>
                      <span className="block text-xs">
                        {phase.provider === 'odds' ? 'Odds API' : 'BDL'} ·{' '}
                        {phase.on ? 'On' : 'Off'} (default{' '}
                        {phase.defaultOn ? 'on' : 'off'}) · {phase.startDate} –{' '}
                        {phase.endDate}
                      </span>
                      {phase.locked && (
                        <span className="block text-xs">
                          Locked · {phase.locked}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-ink-600">
                  {summary.phases
                    ? 'No configured phases.'
                    : 'Phase status unavailable.'}
                </p>
              )}
            </>
          )}
          <h4 className="text-ink-800 font-medium">HTTP requests</h4>
          {summary.requests?.length ? (
            SPORTS_DATA_PROVIDERS.map((provider) => {
              const rows = requestsByProvider[provider]
              if (!rows) return null
              return (
                <div key={provider}>
                  <h5 className="text-ink-800 font-medium">
                    {SPORTS_DATA_PROVIDER_LABELS[provider]}
                  </h5>
                  <ul className="divide-ink-200 divide-y">
                    {rows.map((row) => (
                      <li
                        key={row.role + '/' + row.endpoint}
                        className="text-ink-700 space-y-1 py-2 text-xs"
                      >
                        <div className="break-all font-semibold">
                          {row.endpoint} · {row.role}
                        </div>
                        <div>
                          Successful {row.successes ?? 'Unknown'} · HTTP 401{' '}
                          {row.unauthorized ?? 'Unknown'} · HTTP 429{' '}
                          {row.throttled ?? 'Unknown'} · Other{' '}
                          {row.other ?? 'Unknown'}
                        </div>
                        <div>
                          Last request {timestamp(row.lastRequest)} · HTTP{' '}
                          {row.status ?? 'Unknown'}
                        </div>
                        <div>
                          Last successful HTTP response{' '}
                          {timestamp(row.lastSuccess)}
                        </div>
                        <div>
                          Quota remaining {row.remaining ?? 'Unknown'} · Limit{' '}
                          {row.limit ?? 'Unknown'}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )
            })
          ) : (
            <p className="text-ink-600">
              {summary.requests
                ? 'No requests recorded.'
                : 'Request history unavailable.'}
            </p>
          )}
        </>
      ) : (
        <p className="text-ink-600">
          {loading ? 'Loading league status…' : 'League status unavailable.'}
        </p>
      )}
    </section>
  )
}

const bdlSpeedLabel = (seconds: number) =>
  seconds === 0 ? 'Off' : seconds < 60 ? seconds + ' s' : seconds / 60 + ' min'
