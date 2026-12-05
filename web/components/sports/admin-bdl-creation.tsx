import clsx from 'clsx'
import { sumBy, xor } from 'lodash'
import { useEffect, useRef, useState } from 'react'

import { isEsportsLeague } from 'common/bdl/esports-tournaments'
import type { AutomationLeague } from 'common/bdl/league-automation'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import {
  BdlCreationRequest,
  BdlCreationResult,
  BdlCreationRow,
  creatableKeys,
  createNowRequest,
  creationPreviewRequest,
  selectedCreationRequest,
  summarizeCreation,
} from 'common/bdl/major-creation-selection'
import { MAX_CREATION_GAME_KEYS } from 'common/bdl/major-leagues'
import { Button } from 'web/components/buttons/button'
import { MODAL_CLASS, Modal } from 'web/components/layout/modal'
import { InfoTooltip } from 'web/components/widgets/info-tooltip'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { api } from 'web/lib/api/api'

// Sports Admin's view of what a BALLDONTLIE league creates: a preview (dry
// run) before the switch goes on or on demand, "Create selected" for ticked
// games whether or not the league is on, and "Create now" for a league that
// is on. All of them run the league's own creation code on the server.

const money = (n: number) => 'Ṁ' + n.toLocaleString()
const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })
const kickoff = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})
const label = (league: AutomationLeague) => BDL_LEAGUES[league].label
const leadDays = (league: AutomationLeague) => BDL_LEAGUES[league].maxLeadDays
// The hourly jobs: esports at :15, every other league at :11.
const runMinute = (league: AutomationLeague) =>
  isEsportsLeague(league) ? ':15' : ':11'
const validAnte = (row: BdlCreationRow) =>
  row.ante !== undefined && Number.isFinite(row.ante) ? row.ante : 0

type Run =
  | { status: 'idle' }
  | { status: 'loading'; request: BdlCreationRequest }
  | { status: 'done'; request: BdlCreationRequest; result: BdlCreationResult }
  | { status: 'error'; request: BdlCreationRequest; message: string }

/** One request at a time per caller; a stale or unmounted answer is dropped. */
function useCreationRun() {
  const [run, setRun] = useState<Run>({ status: 'idle' })
  const generation = useRef(0)
  useEffect(
    () => () => {
      generation.current++
    },
    []
  )
  const start = async (request: BdlCreationRequest | undefined) => {
    if (!request) return
    const id = ++generation.current
    setRun({ status: 'loading', request })
    try {
      const result = await api('admin-sports-create-bdl-markets', request)
      if (id === generation.current) setRun({ status: 'done', request, result })
    } catch (error) {
      if (id === generation.current)
        setRun({
          status: 'error',
          request,
          message: error instanceof Error ? error.message : String(error),
        })
    }
  }
  return { run, start }
}

function waitingText(request: BdlCreationRequest) {
  return request.dryRun
    ? 'Asking BALLDONTLIE for the schedule… this can take a minute or two.'
    : 'Creating markets… keep this page open.'
}

export function CreationSummary(props: {
  result: BdlCreationResult
  /** A preview says what would happen; a receipt what did. */
  preview: boolean
  className?: string
}) {
  const { result, preview, className } = props
  const s = summarizeCreation(result.log)
  const verb = preview ? 'Would create' : 'Created'
  const range =
    s.firstStart === undefined || s.lastStart === undefined
      ? undefined
      : day.format(s.firstStart) === day.format(s.lastStart)
      ? day.format(s.firstStart)
      : day.format(s.firstStart) + ' – ' + day.format(s.lastStart)
  const parts = [
    `${verb} ${s.markets.toLocaleString()} ${
      s.markets === 1 ? 'market' : 'markets'
    }`,
    money(s.totalAnte) + ' total ante',
    range,
    s.unpriced > 0 && `${s.unpriced} without an ante`,
    s.skipped > 0 && `${s.skipped} skipped`,
    s.errors > 0 && `${s.errors} ${s.errors === 1 ? 'error' : 'errors'}`,
  ].filter(Boolean)
  return (
    <p className={clsx('text-ink-800 text-sm tabular-nums', className)}>
      {parts.join(' · ')}
    </p>
  )
}

const statusStyle: Record<BdlCreationRow['status'], string> = {
  'dry-run': 'text-primary-700',
  created: 'text-teal-600',
  skipped: 'text-ink-500',
  error: 'text-scarlet-600',
}
const statusText: Record<BdlCreationRow['status'], string> = {
  'dry-run': 'Would create',
  created: 'Created',
  skipped: 'Skipped',
  error: 'Error',
}

export function CreationRows(props: {
  result: BdlCreationResult
  ticked?: string[]
  setTicked?: (keys: string[]) => void
  disabled?: boolean
}) {
  const { result, ticked, setTicked, disabled } = props
  const creatable = new Set(creatableKeys(result))
  if (!result.log.length)
    return (
      <p className="text-ink-600 text-sm">
        No games in the next {leadDays(result.league)} days.
      </p>
    )
  return (
    <ul className="border-ink-200 divide-ink-200 bg-canvas-0 max-h-80 divide-y overflow-y-auto rounded-md border text-sm">
      {result.log.map((row, i) => {
        const key = row.eventId
        const details = [
          row.startTime !== undefined && Number.isFinite(row.startTime)
            ? kickoff.format(row.startTime)
            : undefined,
          row.ante !== undefined && Number.isFinite(row.ante)
            ? money(row.ante)
            : undefined,
          row.reason,
          row.contractId && 'Market ID ' + row.contractId,
        ].filter(Boolean)
        const body = (
          <span className="grid min-w-0 gap-0.5">
            <span className="text-ink-900 break-words">
              {row.question ?? key ?? label(result.league)}
            </span>
            <span className="text-ink-600 break-words text-xs">
              <span className={clsx('font-medium', statusStyle[row.status])}>
                {row.capped ? 'Held by a cap' : statusText[row.status]}
              </span>
              {details.length > 0 && ' · ' + details.join(' · ')}
            </span>
          </span>
        )
        return (
          <li key={(key ?? 'league') + ':' + i} className="px-3 py-2">
            {setTicked && key && creatable.has(key) ? (
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  disabled={disabled}
                  checked={ticked?.includes(key) ?? false}
                  onChange={() => setTicked(xor(ticked ?? [], [key]))}
                />
                {body}
              </label>
            ) : (
              <div className={clsx(setTicked && 'pl-6')}>{body}</div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** Shown when a league is switched on: what it would create, then one click. */
export function SwitchOnDialog(props: {
  league: AutomationLeague
  onConfirm: () => void
  onCancel: () => void
}) {
  const { league, onConfirm, onCancel } = props
  const { run, start } = useCreationRun()
  // One fresh preview each time the dialog mounts.
  useEffect(() => {
    void start(creationPreviewRequest(league))
  }, [])
  // The schedule or lines could not be read: the preview is not the answer.
  const unread =
    run.status === 'done' &&
    run.result.log.some((row) => row.status === 'error' && !row.eventId)
  return (
    <Modal
      open
      setOpen={(next) => {
        if (!next) onCancel()
      }}
      size="lg"
      ariaLabel={'Switch on ' + label(league)}
    >
      <div className={clsx(MODAL_CLASS, 'grid min-w-0 gap-3 text-sm')}>
        <h2 className="text-lg font-semibold">Switch on {label(league)}?</h2>
        <p className="text-ink-600">
          This is what the next automatic run (every hour at {runMinute(league)}
          ) would create now, for games in the next {leadDays(league)} days.
          Later runs add games as they come into range, within the caps. Nothing
          has been created yet.
        </p>
        {run.status === 'loading' && (
          <div role="status" className="flex items-center gap-2">
            <LoadingIndicator size="sm" /> {waitingText(run.request)}
          </div>
        )}
        {run.status === 'error' && (
          <div role="alert" className="flex flex-wrap items-center gap-2">
            <span className="text-scarlet-600">
              Preview failed: {run.message}
            </span>
            <Button
              size="xs"
              color="gray-white"
              onClick={() => void start(creationPreviewRequest(league))}
            >
              Try again
            </Button>
          </div>
        )}
        {run.status === 'done' && (
          <>
            <CreationSummary
              result={run.result}
              preview
              className="font-medium"
            />
            {unread && (
              <div role="alert" className="flex flex-wrap items-center gap-2">
                <span className="text-scarlet-600">
                  BALLDONTLIE could not be read, so this preview is incomplete.
                </span>
                <Button
                  size="xs"
                  color="gray-white"
                  onClick={() => void start(creationPreviewRequest(league))}
                >
                  Try again
                </Button>
              </div>
            )}
            <CreationRows result={run.result} />
          </>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button color="gray-white" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            color="indigo"
            size="sm"
            disabled={run.status !== 'done' || unread}
            onClick={onConfirm}
          >
            Switch on {label(league)}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

/**
 * A league row's preview and manual creation. Nothing is requested until a
 * button is pressed, so the All view makes no provider calls on load.
 */
export function LeagueCreation(props: {
  league: AutomationLeague
  enabled: boolean
  /** Show the game list as soon as a preview arrives (single league view). */
  expanded: boolean
  disabled: boolean
}) {
  const { league, enabled, expanded, disabled } = props
  const { run, start } = useCreationRun()
  const [open, setOpen] = useState(expanded)
  const [ticked, setTicked] = useState<string[]>([])
  const loading = run.status === 'loading'
  const result = run.status === 'done' ? run.result : undefined
  const preview = run.status === 'done' && run.request.dryRun
  const creatable = result ? creatableKeys(result) : []
  // The games the run itself would create; "Tick all" ticks these.
  const planned = creatable.filter((key) =>
    result?.log.some((row) => row.eventId === key && row.status === 'dry-run')
  )
  const selection =
    result && preview ? selectedCreationRequest(result, ticked) : undefined
  const selectedAnte = sumBy(
    result?.log.filter((row) => !!row.eventId && ticked.includes(row.eventId)),
    validAnte
  )
  const go = (request: BdlCreationRequest | undefined) => {
    setTicked([])
    setOpen(expanded)
    void start(request)
  }
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="xs"
          color="gray-white"
          disabled={disabled || loading}
          onClick={() => go(creationPreviewRequest(league))}
        >
          {preview ? 'Preview again' : 'Preview'}
        </Button>
        {enabled && (
          <span className="inline-flex items-center gap-1">
            <Button
              size="xs"
              color="indigo-outline"
              disabled={disabled || loading}
              onClick={() => go(createNowRequest(league))}
            >
              Create now
            </Button>
            <InfoTooltip
              text="Runs this league's hourly creation right now, with the same checks and caps."
              size="sm"
            />
          </span>
        )}
        {result && (
          <CreationSummary
            result={result}
            preview={preview}
            className="min-w-0"
          />
        )}
        {result && result.log.length > 0 && (
          <Button
            size="2xs"
            color="gray-white"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? 'Hide games' : 'Show games'}
          </Button>
        )}
      </div>
      {run.status === 'loading' && (
        <div
          role="status"
          className="text-ink-600 flex items-center gap-2 text-sm"
        >
          <LoadingIndicator size="sm" /> {waitingText(run.request)}
        </div>
      )}
      {run.status === 'error' && (
        <p role="alert" className="text-scarlet-600 text-sm">
          {run.request.dryRun ? 'Preview failed' : 'Creation failed'}:{' '}
          {run.message}
          {!run.request.dryRun &&
            ' Some markets may have been created. Preview again to see which.'}
        </p>
      )}
      {result && open && (
        <div className="grid min-w-0 gap-2">
          {preview && creatable.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Button
                size="2xs"
                color="gray-white"
                disabled={disabled}
                onClick={() =>
                  setTicked(
                    ticked.length
                      ? []
                      : planned.slice(0, MAX_CREATION_GAME_KEYS)
                  )
                }
              >
                {ticked.length ? 'Untick all' : 'Tick all'}
              </Button>
              <span className="inline-flex items-center gap-1">
                <Button
                  size="xs"
                  color="green"
                  disabled={disabled || !selection}
                  onClick={() => go(selection)}
                >
                  Create selected ({ticked.length})
                  {ticked.length > 0 && ' · ' + money(selectedAnte)}
                </Button>
                <InfoTooltip
                  text="Creates only the ticked games, even while the league is off."
                  size="sm"
                />
              </span>
              {!enabled && (
                <span className="text-ink-600 text-xs">
                  Creates just these. The league stays off.
                </span>
              )}
              {planned.length < creatable.length && (
                <span className="text-ink-600 text-xs">
                  Games held by a cap can be ticked instead of others; caps are
                  checked again when you create.
                </span>
              )}
            </div>
          )}
          <CreationRows
            result={result}
            ticked={preview ? ticked : undefined}
            setTicked={preview ? setTicked : undefined}
            disabled={disabled}
          />
        </div>
      )}
    </div>
  )
}
