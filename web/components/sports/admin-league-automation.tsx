import { useEffect, useRef, useState } from 'react'
import { BDL_LEAGUES, BdlLeagueKey } from 'common/bdl/leagues'
import {
  AUTOMATION_WAVES,
  isAutomationLeague,
  LeagueAutomationRow,
  LeagueAutomationChange,
  MAX_KICKOFF_KEEP_AMOUNT,
} from 'common/bdl/league-automation'
import { isEqual } from 'lodash'
import {
  MAX_SPORTS_BASE_ANTE,
  MAX_SPORTS_CREATION_AMOUNT,
} from 'common/bdl/major-leagues'
import { Button } from 'web/components/buttons/button'
import { Input } from 'web/components/widgets/input'
import { InfoTooltip } from 'web/components/widgets/info-tooltip'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import ShortToggle from 'web/components/widgets/short-toggle'
import {
  AdminLeagueGroups,
  type AdminLeagueSelection,
} from './admin-league-filter'
import { LeagueCreation, SwitchOnDialog } from './admin-bdl-creation'
import { api } from 'web/lib/api/api'

const waves: Partial<Record<BdlLeagueKey, number>> = AUTOMATION_WAVES
const money = (n: number | null) =>
  n === null ? 'No cap' : 'Ṁ' + n.toLocaleString()

/** The leagues that share a wave's monthly budget, in AUTOMATION_WAVES order. */
export const waveLeagues = (wave: number) =>
  Object.keys(AUTOMATION_WAVES)
    .filter(isAutomationLeague)
    .filter((key) => AUTOMATION_WAVES[key] === wave)

// One-line definitions; "How this works" at the top of the tab has the rest.
const HELP = {
  ante: 'Mana @ManifoldSports puts into each new market as its starting liquidity.',
  daily: 'Most this league can spend on new market antes per UTC day.',
  wave: (wave: number) =>
    `Monthly ante budget shared by wave ${wave}: ${waveLeagues(wave)
      .map((key) => BDL_LEAGUES[key].shortLabel)
      .join(', ')}.`,
  global:
    'Most ante that can sit in unresolved sports markets at once, across all leagues and providers.',
  kickoff:
    'Worst-case payout each market is withdrawn down to, two minutes before start.',
  kickoffBlank: 'Blank is off; 0 withdraws as much as the pools allow.',
  tournaments: 'Only matches in these esports tournament families get markets.',
  statusOnly: 'This league has no automatic creation yet.',
}

type Settings = {
  league: LeagueAutomationRow
  wave: LeagueAutomationRow
  global: LeagueAutomationRow
}

function CapInput(props: {
  name: string
  label: string
  help: string
  cap: number | null
}) {
  const { name, label, help, cap } = props
  const [limited, setLimited] = useState(cap !== null)
  return (
    <fieldset className="grid content-start gap-1">
      <legend className="text-ink-700 mb-1 font-medium">
        {label} <InfoTooltip text={help} size="sm" />
      </legend>
      <select
        className="border-ink-300 bg-canvas-0 min-h-[40px] rounded border px-2"
        aria-label={label + ' mode'}
        value={limited ? 'limited' : 'none'}
        onChange={(e) => setLimited(e.target.value === 'limited')}
      >
        <option value="none">No cap</option>
        <option value="limited">Set cap</option>
      </select>
      {limited && (
        <Input
          type="number"
          min={0}
          step={1}
          max={MAX_SPORTS_CREATION_AMOUNT}
          aria-label={label + ' amount'}
          required
          className="w-full min-w-0"
          name={name}
          defaultValue={cap ?? ''}
          placeholder="Mana"
        />
      )}
    </fieldset>
  )
}

function LeagueEditor(props: {
  settings: Settings
  wave: number
  busy: boolean
  save: (changes: LeagueAutomationChange[]) => void
  close: () => void
}) {
  const {
    settings: { league, wave: budget, global },
    wave,
    busy,
    save,
    close,
  } = props
  return (
    <form
      className="bg-canvas-50 border-ink-200 grid gap-3 rounded-md border p-3 text-sm"
      aria-label="League settings"
      onSubmit={(e) => {
        e.preventDefault()
        const fields = new FormData(e.currentTarget)
        const amount = (key: string) =>
          fields.has(key) ? Number(fields.get(key)) : null
        const tournaments = fields.get('tournaments')
        const esports =
          typeof tournaments === 'string'
            ? {
                esportsTournaments: tournaments
                  .split('\n')
                  .map((s) => s.trim())
                  .filter(Boolean),
              }
            : {}
        const changes = [
          {
            expected: league,
            next: {
              ...league,
              ...esports,
              baseAnte: amount('ante'),
              cap: amount('daily'),
              // Blank is off.
              kickoffKeepAmount:
                String(fields.get('kickoffKeep') ?? '').trim() === ''
                  ? null
                  : Number(fields.get('kickoffKeep')),
            },
          },
          { expected: budget, next: { ...budget, cap: amount('wave') } },
          { expected: global, next: { ...global, cap: amount('global') } },
        ].filter(({ expected, next }) => !isEqual(expected, next))
        if (changes.length) save(changes)
        else close()
      }}
    >
      <fieldset
        disabled={busy}
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
      >
        <label
          htmlFor={league.scope + '-base-ante'}
          className="text-ink-700 grid content-start gap-1 font-medium"
        >
          <span>
            Ante per market (Ṁ) <InfoTooltip text={HELP.ante} size="sm" />
          </span>
          <Input
            id={league.scope + '-base-ante'}
            type="number"
            required
            step={1}
            min={1}
            max={MAX_SPORTS_BASE_ANTE}
            className="w-full min-w-0"
            name="ante"
            defaultValue={league.baseAnte ?? ''}
          />
        </label>
        <div className="grid content-start gap-1">
          <span className="text-ink-700 font-medium">
            <label htmlFor={league.scope + '-kickoff-keep'}>
              Left at kickoff (Ṁ)
            </label>{' '}
            <InfoTooltip text={HELP.kickoffBlank} size="sm" />
          </span>
          <Input
            id={league.scope + '-kickoff-keep'}
            type="number"
            step={1}
            min={0}
            max={MAX_KICKOFF_KEEP_AMOUNT}
            placeholder="Off"
            className="w-full min-w-0"
            name="kickoffKeep"
            aria-describedby={league.scope + '-kickoff-keep-help'}
            defaultValue={league.kickoffKeepAmount ?? ''}
          />
          <span
            id={league.scope + '-kickoff-keep-help'}
            className="text-ink-600 text-xs"
          >
            Liquidity is withdrawn down to this 2 minutes before start; everyone
            gets their share back.
          </span>
        </div>
        <CapInput
          label="League daily cap"
          name="daily"
          help={HELP.daily}
          cap={league.cap}
        />
        <CapInput
          label={'Wave ' + wave + ' monthly cap'}
          name="wave"
          help={HELP.wave(wave)}
          cap={budget.cap}
        />
        <CapInput
          label="Global open cap"
          name="global"
          help={HELP.global}
          cap={global.cap}
        />
        {league.esportsTournaments && (
          <div className="grid gap-1 sm:col-span-2">
            <span className="text-ink-700 font-medium">
              <label htmlFor="league-tournaments">
                Eligible tournament families
              </label>{' '}
              <InfoTooltip text={HELP.tournaments} size="sm" />
            </span>
            <textarea
              id="league-tournaments"
              name="tournaments"
              rows={5}
              maxLength={2592}
              className="border-ink-300 bg-canvas-0 rounded border p-2"
              defaultValue={league.esportsTournaments.join('\n')}
            />
            <span className="text-ink-600 text-xs">
              One family per line. An empty list stops new match funding.
            </span>
          </div>
        )}
      </fieldset>
      <p className="text-ink-600 text-xs">
        The wave {wave} cap is shared each month by{' '}
        {waveLeagues(wave)
          .map((key) => BDL_LEAGUES[key].label)
          .join(', ')}
        . The global cap covers open market funding across all leagues.
      </p>
      <div className="flex gap-2">
        <Button type="submit" color="indigo" size="sm" disabled={busy}>
          Save settings
        </Button>
        <Button
          type="button"
          color="gray-white"
          size="sm"
          disabled={busy}
          onClick={close}
        >
          Cancel
        </Button>
      </div>
    </form>
  )
}

export function AdminLeagueAutomation({
  selectedLeague,
  busy,
  setBusy,
}: {
  busy: boolean
  selectedLeague: AdminLeagueSelection
  setBusy: (value: boolean) => void
}) {
  const [revision, setRevision] = useState(0)
  const [response, setResponse] = useState<{
    revision: number
    rows: LeagueAutomationRow[] | null
  }>()
  // The last rows stay up while a refresh runs, so previews and receipts in
  // the rows survive a save. Their controls wait for the fresh rows.
  const fresh = response?.revision === revision
  const data = response?.rows
  const refresh = () => setRevision((n) => n + 1)
  useEffect(() => {
    const controller = new AbortController()
    const receive = (rows: LeagueAutomationRow[] | null) => {
      if (!controller.signal.aborted) setResponse({ revision, rows })
    }
    void api(
      'admin-sports-league-automation',
      {},
      { cache: 'no-store', signal: controller.signal }
    ).then(
      ({ rows }) => receive(rows),
      () => receive(null)
    )
    return () => controller.abort()
  }, [revision])
  const [editing, setEditing] = useState<Settings>()
  // A league being switched on waits here while its preview shows.
  const [switching, setSwitching] = useState<Settings>()
  const writing = useRef(false)
  const [message, setMessage] = useState('')
  const save = async (changes: LeagueAutomationChange[]) => {
    if (writing.current) return
    writing.current = true
    setBusy(true)
    setMessage('')
    try {
      await api('admin-set-sports-league-automation', { changes })
      setEditing(undefined)
      setMessage('Settings saved.')
    } catch (err: unknown) {
      setEditing(undefined)
      setMessage(
        err instanceof Error ? err.message : 'Could not save league settings.'
      )
    } finally {
      refresh()
      writing.current = false
      setBusy(false)
    }
  }
  if (fresh && data === null)
    return (
      <div role="alert" className="flex items-center gap-3">
        Could not load league settings.{' '}
        <Button size="sm" color="gray-white" onClick={refresh}>
          Retry
        </Button>
      </div>
    )
  if (!data) return <LoadingIndicator />
  const locked = busy || !fresh
  const rows = new Map(data.map((row) => [row.scope, row]))
  return (
    <section aria-label="BALLDONTLIE league automation" className="grid gap-4">
      <div>
        <h2 className="text-lg font-semibold">League automation</h2>
        <p className="text-ink-600 text-sm">
          Switch on a league to create eligible markets every hour (at :11,
          esports at :15); you see what it would create first. Switching it off
          stops new funding. Existing markets continue to settle and receive
          corrections. Preview any league, and create ticked games even while it
          is off.
        </p>
      </div>
      <p
        role="status"
        aria-live="polite"
        className="text-ink-700 text-sm empty:hidden"
      >
        {message}
      </p>
      {switching && isAutomationLeague(switching.league.scope) && (
        <SwitchOnDialog
          league={switching.league.scope}
          onCancel={() => setSwitching(undefined)}
          onConfirm={() => {
            const { league, wave, global } = switching
            setSwitching(undefined)
            // Only enable against the full set of caps shown to the operator.
            void save([
              { expected: league, next: { ...league, enabled: true } },
              { expected: wave, next: wave },
              { expected: global, next: global },
            ])
          }}
        />
      )}
      <AdminLeagueGroups selected={selectedLeague}>
        {(key) => {
          const label = BDL_LEAGUES[key].label
          const waveNumber = waves[key]
          if (waveNumber === undefined)
            return (
              <li
                key={key}
                className="text-ink-600 flex justify-between gap-2 p-3 text-sm"
              >
                <span>{label}</span>
                <InfoTooltip text={HELP.statusOnly}>Status only</InfoTooltip>
              </li>
            )
          const league = rows.get(key),
            wave = rows.get('wave:' + waveNumber),
            global = rows.get('global')
          if (!league || !wave || !global)
            return (
              <li key={key} className="p-3 text-sm">
                {label} · Settings unavailable
              </li>
            )
          const open = editing?.league.scope === key
          const details = [
            {
              name: 'Ante',
              help: HELP.ante,
              value:
                league.baseAnte === null
                  ? 'Unavailable'
                  : money(league.baseAnte),
            },
            { name: 'Daily cap', help: HELP.daily, value: money(league.cap) },
            {
              name: 'Wave ' + waveNumber + ' cap',
              help: HELP.wave(waveNumber),
              value: money(wave.cap),
            },
            {
              name: 'Global open cap',
              help: HELP.global,
              value: money(global.cap),
            },
          ]
          return (
            <li key={key} className="grid gap-3 p-3">
              <div className="grid grid-cols-[1fr_auto] items-center gap-3 md:grid-cols-[minmax(12rem,1.2fr)_3fr_auto]">
                <div className="flex items-center gap-2">
                  <ShortToggle
                    ariaLabel={'Automatic creation for ' + label}
                    on={league.enabled}
                    size="sm"
                    disabled={locked || !!editing || !!switching}
                    setOn={(enabled) => {
                      setMessage('')
                      // On waits for the preview; off needs none.
                      if (enabled) setSwitching({ league, wave, global })
                      else
                        void save([
                          {
                            expected: league,
                            next: { ...league, enabled: false },
                          },
                        ])
                    }}
                  />
                  <span className="font-semibold">{label}</span>
                </div>
                <dl className="order-3 col-span-2 grid grid-cols-2 gap-x-2 gap-y-1 text-sm sm:grid-cols-3 md:order-none md:col-span-1">
                  {details.map(({ name, help, value }) => (
                    <div key={name}>
                      <dt className="text-ink-500 text-xs">
                        <InfoTooltip text={help}>{name}</InfoTooltip>
                      </dt>
                      <dd className="text-ink-800 tabular-nums">{value}</dd>
                    </div>
                  ))}
                  <div className="col-span-2 sm:col-span-3">
                    <dt className="sr-only">Kickoff</dt>
                    <dd className="text-ink-600 text-xs">
                      <InfoTooltip text={HELP.kickoff}>Kickoff</InfoTooltip>
                      {league.kickoffKeepAmount === null
                        ? ': off'
                        : ': leaves ' + money(league.kickoffKeepAmount)}
                    </dd>
                  </div>
                </dl>
                <Button
                  type="button"
                  size="xs"
                  color="gray-white"
                  aria-label={'Edit ' + label + ' settings'}
                  aria-expanded={open}
                  disabled={locked || (!!editing && !open)}
                  onClick={() => {
                    setMessage('')
                    setEditing(open ? undefined : { league, wave, global })
                  }}
                >
                  Settings
                </Button>
              </div>
              {editing && open && (
                <LeagueEditor
                  settings={editing}
                  wave={waveNumber}
                  busy={locked}
                  save={(changes) => void save(changes)}
                  close={() => setEditing(undefined)}
                />
              )}
              {isAutomationLeague(key) && (
                <LeagueCreation
                  league={key}
                  enabled={league.enabled}
                  expanded={selectedLeague !== 'all'}
                  disabled={locked}
                />
              )}
            </li>
          )
        }}
      </AdminLeagueGroups>
    </section>
  )
}
