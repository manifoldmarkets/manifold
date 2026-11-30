import clsx from 'clsx'
import { useState } from 'react'
import toast from 'react-hot-toast'

import {
  KICKOFF_MODES,
  KickoffAdminRow,
  KickoffMode,
} from 'common/sports-kickoff-liquidity'
import { formatMoney } from 'common/util/format'
import { Button } from 'web/components/buttons/button'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { ChoicesToggleGroup } from 'web/components/widgets/choices-toggle-group'
import { Input } from 'web/components/widgets/input'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { api } from 'web/lib/api/api'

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
        A game on a good line opens at Ṁ2,000 in live mode, and two minutes
        before kickoff its liquidity comes back down to a Ṁ1,000 worst case. The
        code caps this environment at <strong>{data.cap}</strong>. Code switches
        in the API&apos;s build: LP units {onOff(data.switches.lpUnitsEnabled)},
        pool withdrawal {onOff(data.switches.linkedPoolWithdrawalEnabled)}.{' '}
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

      <Col className="gap-2">
        <div className="text-ink-600 text-xs font-medium">Switch</div>
        {data.modes.length === 0 ? (
          <div className="text-ink-500 text-sm">
            Nothing set: every game is off.
          </div>
        ) : (
          <ul className="text-sm">
            {data.modes.map((m) => (
              <li key={m.target}>
                <span className="font-mono">{m.target}</span>: {m.mode}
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
          <span className="text-ink-500">Live for kickoffs from</span>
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

      <ActionTable title="Needs attention" rows={data.needsAttention} />
      <ActionTable title="Next 24 hours" rows={data.next24h} />
      <ActionTable title="Last 48 hours" rows={data.last48h} />
    </Col>
  )
}

function Stat(props: { label: string; value: string }) {
  return (
    <Col className="bg-canvas-50 rounded px-3 py-2">
      <span className="text-ink-500 text-xs">{props.label}</span>
      <span className="text-ink-900 font-semibold">{props.value}</span>
    </Col>
  )
}

const money = (x: number | undefined) => (x === undefined ? '' : formatMoney(x))

function ActionTable(props: { title: string; rows: KickoffAdminRow[] }) {
  const { title, rows } = props
  return (
    <Col className="gap-1">
      <div className="text-ink-600 text-xs font-medium">
        {title} ({rows.length})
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
