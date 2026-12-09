import clsx from 'clsx'
import { useState } from 'react'
import toast from 'react-hot-toast'

import {
  DEFAULT_KICKOFF_ADD_ANTE,
  DEFAULT_KICKOFF_WITHDRAW_TO,
  KICKOFF_MODES,
  KickoffAdminRow,
  KickoffAdminView,
  kickoffCompetitionEditorSave,
  KickoffCompetitionDraft,
  KickoffMode,
  MAX_KICKOFF_ADD_ANTE,
  MAX_KICKOFF_WITHDRAW_TO,
  MIN_BOOKS,
} from 'common/sports-kickoff-liquidity'
import { formatMoney } from 'common/util/format'
import { Button } from 'web/components/buttons/button'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { ChoicesToggleGroup } from 'web/components/widgets/choices-toggle-group'
import { InfoTooltip } from 'web/components/widgets/info-tooltip'
import { Input } from 'web/components/widgets/input'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { Select } from 'web/components/widgets/select'
import ShortToggle from 'web/components/widgets/short-toggle'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { api } from 'web/lib/api/api'

// One-line definitions; "How this works" at the top of the tab has the rest.
const HELP = {
  outstanding:
    'House mana in unresolved game markets above what each keeps at kickoff.',
  switch:
    'Off, dry run (records only), drain (withdraws only) or live, per target; the lowest applies.',
  window:
    'Live applies only to kickoffs in this window; the rest run as dry run.',
  competitions:
    'Odds API competitions; BALLDONTLIE leagues set this in League automation.',
  mode: 'Dry run only records; drain only withdraws; live withdraws and adds antes.',
  autoAdd: `In live mode, a game quoted by ${MIN_BOOKS}+ bookmakers opens at this ante.`,
  autoWithdraw:
    'Two minutes before start, withdraws liquidity down to the amount left at kickoff.',
  needsAttention: "Actions the job couldn't finish or flagged; check each one.",
}

// Kickoff liquidity for the game markets: the switch, and what the live and
// dry-run plans did and are about to do.
export function AdminKickoffLiquidity() {
  const { data, refresh } = useAPIGetter('admin-sports-kickoff-liquidity', {})
  const [target, setTarget] = useState('global')
  const [mode, setMode] = useState<KickoffMode>('dry-run')
  const [saving, setSaving] = useState(false)
  // A live window's bounds, as local date and time.
  const [from, setFrom] = useState('')
  const [until, setUntil] = useState('')

  if (!data) return <LoadingIndicator />
  const onOff = (x: boolean) => (x ? 'on' : 'off')
  const ms = (local: string) => {
    const t = local ? new Date(local).getTime() : NaN
    return Number.isFinite(t) ? t : undefined
  }

  // Set mode keeps the target's window; Set window replaces it with the
  // bounds given (an empty one is open); Clear window removes both.
  const save = async (window: 'keep' | 'set' | 'clear') => {
    setSaving(true)
    try {
      await api('admin-sports-set-kickoff-liquidity-mode', {
        target,
        mode,
        ...(window === 'set'
          ? { liveFrom: ms(from), liveUntil: ms(until), clearWindow: true }
          : {}),
        ...(window === 'clear' ? { clearWindow: true } : {}),
      })
      await refresh()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Col className="gap-4">
      <p className="text-ink-500 text-sm">
        Two minutes before kickoff, a game market in the job is withdrawn down
        to the amount left at kickoff: a legacy Odds competition&apos;s
        auto-withdraw below, a BALLDONTLIE league&apos;s &quot;Left at kickoff
        (Ṁ)&quot; in League automation. With auto-add, a legacy Odds game on a
        good line opens at the competition&apos;s ante in live mode. The code
        caps this environment at <strong>{data.cap}</strong>; nothing moves mana
        unless both code switches are on. Code switches in the API&apos;s build:
        LP units {onOff(data.switches.lpUnitsEnabled)}, pool withdrawal{' '}
        {onOff(data.switches.linkedPoolWithdrawalEnabled)}.{' '}
        {data.heartbeat ? (
          <>
            The scheduler&apos;s last run (
            {new Date(data.heartbeat.time).toLocaleString()}): LP units{' '}
            {onOff(data.heartbeat.switches.lpUnitsEnabled)}, pool withdrawal{' '}
            {onOff(data.heartbeat.switches.linkedPoolWithdrawalEnabled)}.
          </>
        ) : (
          'No scheduler run yet.'
        )}
      </p>

      <Row className="flex-wrap gap-4 text-sm">
        <Stat
          label="Outstanding"
          help={HELP.outstanding}
          value={formatMoney(data.totals.outstanding)}
        />
        <Stat
          label="Withdrawn today"
          value={formatMoney(data.totals.withdrawnToday)}
        />
        <Stat
          label="Dry run would withdraw today"
          value={formatMoney(data.totals.dryRunWouldWithdraw)}
        />
      </Row>

      <CompetitionControls data={data} onSaved={refresh} />

      <Col className="gap-2">
        <div className="text-ink-600 text-xs font-medium">
          Switch <InfoTooltip text={HELP.switch} size="sm" />
        </div>
        {data.modes.length === 0 ? (
          <div className="text-ink-500 text-sm">
            Nothing set: every legacy Odds game is off.
          </div>
        ) : (
          <ul className="text-sm">
            {data.modes.map((m) => (
              <li key={m.target}>
                <span className="font-mono">{m.target}</span>: {m.mode}
                {m.autoAdd !== undefined &&
                  `; auto-add ${
                    m.autoAdd ? `on at ${formatMoney(m.addAnte ?? 0)}` : 'off'
                  }; auto-withdraw ${
                    m.autoWithdraw
                      ? `on, leaving ${formatMoney(m.withdrawTo ?? 0)}`
                      : 'off'
                  }`}
                {(m.liveFrom || m.liveUntil) &&
                  ` (live for kickoffs ${
                    m.liveFrom ? new Date(m.liveFrom).toLocaleString() : '…'
                  } to ${
                    m.liveUntil ? new Date(m.liveUntil).toLocaleString() : '…'
                  })`}
              </li>
            ))}
          </ul>
        )}
        <Row className="flex-wrap items-center gap-2">
          <Input
            className="w-72"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder="global, competition:<id> or game:<market id>"
          />
          <ChoicesToggleGroup
            currentChoice={mode}
            choicesMap={Object.fromEntries(KICKOFF_MODES.map((m) => [m, m]))}
            setChoice={(c) => setMode(c as KickoffMode)}
          />
          <Button size="sm" loading={saving} onClick={() => save('keep')}>
            Set mode
          </Button>
        </Row>
        <Row className="flex-wrap items-center gap-2 text-sm">
          <span className="text-ink-500">
            Live for kickoffs from <InfoTooltip text={HELP.window} size="sm" />
          </span>
          <Input
            type="datetime-local"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
          <span className="text-ink-500">until</span>
          <Input
            type="datetime-local"
            value={until}
            onChange={(e) => setUntil(e.target.value)}
          />
          <Button
            size="sm"
            color="gray-outline"
            loading={saving}
            onClick={() => save('set')}
          >
            Set window
          </Button>
          <Button
            size="sm"
            color="gray-outline"
            loading={saving}
            onClick={() => save('clear')}
          >
            Clear window
          </Button>
        </Row>
      </Col>

      <ActionTable
        title="Needs attention"
        help={HELP.needsAttention}
        rows={data.needsAttention}
      />
      <ActionTable title="Next 24 hours" rows={data.next24h} />
      <ActionTable title="Last 48 hours" rows={data.last48h} />
    </Col>
  )
}

// A legacy Odds competition's controls, one at a time: its mode, auto-add
// with the ante a good line opens at, and auto-withdraw with the amount
// left at kickoff. The editor keeps the row as it opened it, and saves
// against that.
function CompetitionControls(props: {
  data: KickoffAdminView
  onSaved: () => Promise<void> | void
}) {
  const { data, onSaved } = props
  const [id, setId] = useState('')
  const [saving, setSaving] = useState(false)
  const rows = new Map(data.modes.map((m) => [m.target, m]))
  const set = data.competitions.filter((c) => rows.has(`competition:${c.id}`))
  const current = id ? rows.get(`competition:${id}`) : undefined
  const [draft, setDraft] = useState<KickoffCompetitionDraft>()
  // The row as the editor opened it, with its updated time.
  const [opened, setOpened] = useState<typeof current>()
  const pick = (next: string) => {
    setId(next)
    const row = rows.get(`competition:${next}`)
    setOpened(row)
    setDraft({
      mode: row?.mode ?? 'off',
      autoAdd: row?.autoAdd ?? false,
      addAnte: row?.addAnte ?? DEFAULT_KICKOFF_ADD_ANTE,
      autoWithdraw: row?.autoWithdraw ?? false,
      withdrawTo: row?.withdrawTo ?? DEFAULT_KICKOFF_WITHDRAW_TO,
    })
  }
  const valid =
    !!draft &&
    Number.isInteger(draft.addAnte) &&
    draft.addAnte >= 1 &&
    draft.addAnte <= MAX_KICKOFF_ADD_ANTE &&
    Number.isInteger(draft.withdrawTo) &&
    draft.withdrawTo >= 0 &&
    draft.withdrawTo <= MAX_KICKOFF_WITHDRAW_TO
  const save = async () => {
    if (!draft || !valid) return
    // Only what changed, against the row as the editor opened it; a row
    // changed since is shown again as it is now, and nothing is sent.
    const attempt = kickoffCompetitionEditorSave({ opened, current, draft })
    if (attempt.stale) {
      toast.error(
        'This competition changed since you opened it. Its current values are shown.'
      )
      pick(id)
      return
    }
    const { change } = attempt
    if (Object.keys(change).length === 1) {
      toast('Nothing changed')
      return
    }
    setSaving(true)
    try {
      await api('admin-sports-set-kickoff-liquidity-mode', {
        target: `competition:${id}`,
        ...change,
      })
      toast.success('Competition saved')
      setId('')
      setDraft(undefined)
      setOpened(undefined)
      await onSaved()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Col className="gap-2">
      <div className="text-ink-600 text-xs font-medium">
        Legacy Odds competitions{' '}
        <InfoTooltip text={HELP.competitions} size="sm" />
      </div>
      {set.length > 0 && (
        <div className="overflow-x-auto">
          <table className="text-ink-700 w-full text-left text-xs">
            <thead className="text-ink-500">
              <tr>
                {['Competition', 'Mode', 'Auto-add', 'Auto-withdraw'].map(
                  (h) => (
                    <th key={h} className="px-2 py-1 font-medium">
                      {h}
                    </th>
                  )
                )}
              </tr>
            </thead>
            <tbody>
              {set.map((c) => {
                const r = rows.get(`competition:${c.id}`)!
                return (
                  <tr
                    key={c.id}
                    className="border-ink-200 hover:bg-canvas-50 cursor-pointer border-t"
                    onClick={() => pick(c.id)}
                  >
                    <td className="px-2 py-1">{c.label}</td>
                    <td className="px-2 py-1">{r.mode}</td>
                    <td className="px-2 py-1">
                      {r.autoAdd ? formatMoney(r.addAnte ?? 0) : 'Off'}
                    </td>
                    <td className="px-2 py-1">
                      {r.autoWithdraw
                        ? `leaves ${formatMoney(r.withdrawTo ?? 0)}`
                        : 'Off'}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <Select
        className="h-10 w-full max-w-md"
        aria-label="Competition"
        value={id}
        onChange={(e) => pick(e.target.value)}
      >
        <option value="">Choose a competition…</option>
        {data.competitions.map((c) => (
          <option key={c.id} value={c.id}>
            {c.label} ({c.id})
          </option>
        ))}
      </Select>
      {draft && id && (
        <Col className="bg-canvas-50 border-ink-200 gap-3 rounded-md border p-3 text-sm">
          <Row className="flex-wrap items-center gap-2">
            <span className="text-ink-600">
              Mode <InfoTooltip text={HELP.mode} size="sm" />
            </span>
            <ChoicesToggleGroup
              currentChoice={draft.mode}
              choicesMap={Object.fromEntries(KICKOFF_MODES.map((m) => [m, m]))}
              setChoice={(c) => setDraft({ ...draft, mode: c as KickoffMode })}
            />
          </Row>
          <div className="grid gap-3 sm:grid-cols-2">
            <Col className="gap-1">
              <Row className="items-center gap-2">
                <ShortToggle
                  size="sm"
                  ariaLabel="Auto-add"
                  on={draft.autoAdd}
                  setOn={(autoAdd) => setDraft({ ...draft, autoAdd })}
                />
                <span className="text-ink-700 font-medium">
                  Auto-add <InfoTooltip text={HELP.autoAdd} size="sm" />
                </span>
              </Row>
              <label
                htmlFor="kickoff-add-ante"
                className="text-ink-600 grid gap-1"
              >
                Opening ante on a good line (Ṁ)
                <Input
                  id="kickoff-add-ante"
                  type="number"
                  min={1}
                  max={MAX_KICKOFF_ADD_ANTE}
                  step={1}
                  disabled={!draft.autoAdd}
                  className="w-full min-w-0"
                  value={draft.addAnte}
                  onChange={(e) =>
                    setDraft({ ...draft, addAnte: Number(e.target.value) })
                  }
                />
              </label>
            </Col>
            <Col className="gap-1">
              <Row className="items-center gap-2">
                <ShortToggle
                  size="sm"
                  ariaLabel="Auto-withdraw"
                  on={draft.autoWithdraw}
                  setOn={(autoWithdraw) => setDraft({ ...draft, autoWithdraw })}
                />
                <span className="text-ink-700 font-medium">
                  Auto-withdraw{' '}
                  <InfoTooltip text={HELP.autoWithdraw} size="sm" />
                </span>
              </Row>
              <label
                htmlFor="kickoff-withdraw-to"
                className="text-ink-600 grid gap-1"
              >
                Left at kickoff (Ṁ)
                <Input
                  id="kickoff-withdraw-to"
                  type="number"
                  min={0}
                  max={MAX_KICKOFF_WITHDRAW_TO}
                  step={1}
                  disabled={!draft.autoWithdraw}
                  className="w-full min-w-0"
                  value={draft.withdrawTo}
                  onChange={(e) =>
                    setDraft({ ...draft, withdrawTo: Number(e.target.value) })
                  }
                />
              </label>
              <span className="text-ink-500 text-xs">
                Liquidity is withdrawn down to this 2 minutes before start;
                everyone gets their share back.
              </span>
            </Col>
          </div>
          <Row className="gap-2">
            <Button
              size="sm"
              color="indigo"
              loading={saving}
              disabled={!valid}
              onClick={save}
            >
              Save {current ? '' : 'new '}competition
            </Button>
            <Button
              size="sm"
              color="gray-white"
              disabled={saving}
              onClick={() => {
                setId('')
                setDraft(undefined)
                setOpened(undefined)
              }}
            >
              Cancel
            </Button>
          </Row>
        </Col>
      )}
    </Col>
  )
}

function Stat(props: { label: string; value: string; help?: string }) {
  return (
    <Col className="bg-canvas-50 rounded px-3 py-2">
      <span className="text-ink-500 text-xs">
        {props.label}
        {props.help && (
          <>
            {' '}
            <InfoTooltip text={props.help} size="sm" />
          </>
        )}
      </span>
      <span className="text-ink-900 font-semibold">{props.value}</span>
    </Col>
  )
}

const money = (x: number | undefined) => (x === undefined ? '' : formatMoney(x))

function ActionTable(props: {
  title: string
  rows: KickoffAdminRow[]
  help?: string
}) {
  const { title, rows, help } = props
  return (
    <Col className="gap-1">
      <div className="text-ink-600 text-xs font-medium">
        {title} ({rows.length})
        {help && (
          <>
            {' '}
            <InfoTooltip text={help} size="sm" />
          </>
        )}
      </div>
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="text-ink-700 w-full text-left text-xs">
            <thead className="text-ink-500">
              <tr>
                {[
                  'Plan',
                  'Game',
                  'Action',
                  'State',
                  'Kickoff',
                  'Due',
                  'Amount',
                  'House',
                  "Others' pending",
                  'Others by units',
                  'Notes',
                ].map((h) => (
                  <th key={h} className="px-2 py-1 font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={`${r.run}-${r.id}`}
                  className={clsx(
                    'border-ink-200 border-t',
                    r.state === 'needs_attention' && 'bg-scarlet-50'
                  )}
                >
                  <td className="px-2 py-1">{r.run}</td>
                  <td className="px-2 py-1">
                    <a
                      className="text-primary-700 hover:underline"
                      href={`/market/${r.contractId}`}
                    >
                      {r.question || r.contractId}
                    </a>
                  </td>
                  <td className="px-2 py-1">
                    {r.action}
                    {r.seq > 1 ? ` ${r.seq}` : ''}
                  </td>
                  <td className="px-2 py-1">{r.state}</td>
                  <td className="px-2 py-1">
                    {new Date(r.kickoffTime).toLocaleString()}
                  </td>
                  <td className="px-2 py-1">
                    {new Date(r.dueTime).toLocaleTimeString()}
                  </td>
                  <td className="px-2 py-1">{money(r.amount)}</td>
                  <td className="px-2 py-1">{money(r.houseCredit)}</td>
                  <td className="px-2 py-1">{money(r.othersPending)}</td>
                  <td className="px-2 py-1">{money(r.othersByUnits)}</td>
                  <td className="px-2 py-1">
                    {[
                      r.capped && `capped${r.reason ? `: ${r.reason}` : ''}`,
                      r.attention && 'attention',
                      r.incident && 'late',
                      r.emergencyReason && `trigger: ${r.emergencyReason}`,
                      r.lastError,
                    ]
                      .filter(Boolean)
                      .join('; ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Col>
  )
}
