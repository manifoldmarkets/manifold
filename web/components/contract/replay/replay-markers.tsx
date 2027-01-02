import {
  ChevronDownIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
} from '@heroicons/react/outline'
import { TbPencilPlus } from 'react-icons/tb'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  chartEvents,
  eventOdds,
  filmTime,
  markerPreview,
  markerRange,
  withChartEvents,
  type ChartEvent,
  type ChartNote,
  type MarkerTiming,
} from './chart-events'
import type { Plan } from './model'
import { day, zone, pacificInput, pacificInstants } from './pacific'
import { compactNote } from './replay-stories'
import { plainLabel } from './replay-flags'

const modes: [MarkerTiming, string][] = [
  [0, 'Keep moving'],
  [1, 'Pause 1s'],
  [2, 'Pause 2s'],
  [3, 'Pause 3s'],
  ['line', 'Chart only'],
]
const labelFor = (timing: MarkerTiming) =>
  modes.find(([key]) => key === timing)![1]
const stamp = (time: number) =>
  day(time) + ' · ' + pacificInput(time).slice(11) + ' ' + zone(time)
type Draft = { time: number; event?: ChartEvent }

// This state lives for one editor session. Local notes use negative keys
// so edits, removals and imported annotation ids cannot collide.
export function useReplayMarkers(
  base: Plan | undefined,
  notes: ChartNote[] | null
) {
  const [local, setLocal] = useState<ChartNote[]>([])
  const nextId = useRef(-1)
  const [captions, setCaptions] = useState<Record<number, string>>({})
  const [labels, setLabels] = useState<Record<number, string>>({})
  const [labelHeights, setLabelHeights] = useState<Record<number, number>>({})
  const [position, setPosition] = useState<{ id: number; height?: number }>()
  const [times, setTimes] = useState<Record<number, number>>({})
  const [timing, setTiming] = useState<MarkerTiming>(0)
  const [overrides, setOverrides] = useState<Record<number, MarkerTiming>>({})
  const [hidden, setHidden] = useState<Set<number>>(new Set())
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<Draft>()
  const jump = useRef<number>()
  // The scoreboard and VAR corrections always use the original notes,
  // even if the creator retimes or hides a goal in their video.
  const scores = useMemo(
    () => (base && notes ? chartEvents(base, notes) : []),
    [base, notes]
  )
  const events = useMemo(() => {
    if (!base || (!local.length && !Object.keys(times).length)) return scores
    const imported = (notes ?? []).map((n) =>
      times[n.id] == null ? n : { ...n, event_time: times[n.id] }
    )
    return chartEvents(base, [...imported, ...local])
  }, [base, notes, times, local, scores])
  const selected = useMemo(
    () => events.filter((e) => !hidden.has(e.id)),
    [events, hidden]
  )
  const plan = useMemo(
    () => base && withChartEvents(base, selected, timing, overrides),
    [base, selected, timing, overrides]
  )
  const edit = (time: number, event?: ChartEvent) => {
    setDraft({ time, event })
    setOpen(true)
  }
  const toggle = (id: number) => {
    const next = new Set(hidden)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setHidden(next)
  }
  const remove = (id: number) => {
    const nextLabels = { ...labels }
    delete nextLabels[id]
    setLabels(nextLabels)
    const heights = { ...labelHeights }
    delete heights[id]
    setLabelHeights(heights)
    setLocal(local.filter((n) => n.id !== id))
    const next = { ...overrides }
    delete next[id]
    setOverrides(next)
    if (hidden.has(id)) toggle(id)
  }
  const save = (
    time: number,
    caption: string,
    label: string,
    mode?: MarkerTiming
  ) => {
    if (!draft || !base) return
    const id = draft.event?.id ?? nextId.current--
    setLabels({ ...labels, [id]: label })
    if (id < 0) {
      const note = {
        id,
        event_time: time,
        text: caption,
        contract_id: base.tape.market.id,
        answer_id: null,
      }
      setLocal([...local.filter((n) => n.id !== id), note])
    } else {
      if (time !== draft.time) setTimes({ ...times, [id]: time })
      setCaptions({ ...captions, [id]: caption })
    }
    const next = { ...overrides }
    if (mode == null) delete next[id]
    else next[id] = mode
    setOverrides(next)
    if (hidden.has(id)) toggle(id)
    jump.current = id
    setDraft(undefined)
  }
  return {
    plan,
    events,
    selected,
    scores,
    times,
    captions,
    labels,
    labelHeights,
    setLabelHeights,
    position,
    setPosition,
    timing,
    setTiming,
    overrides,
    hidden,
    toggle,
    remove,
    open,
    setOpen,
    draft,
    setDraft,
    edit,
    save,
    jump,
  }
}
type Markers = ReturnType<typeof useReplayMarkers>
const field =
  'bg-canvas-0 border-ink-300 text-ink-900 min-w-0 rounded-lg border px-2 py-2 text-base font-normal md:text-sm'
const action =
  'text-primary-600 hover:text-primary-700 flex min-h-[36px] items-center gap-1 text-sm font-medium'
function Timing({
  value,
  change,
  fallback,
}: {
  value?: MarkerTiming
  change: (next?: MarkerTiming) => void
  fallback?: MarkerTiming
}) {
  return (
    <select
      id={fallback == null ? 'replay-default-timing' : 'replay-marker-timing'}
      className={field + ' max-w-[67%] !py-1.5 !pr-7 !text-sm'}
      value={value ?? ''}
      onChange={(e) =>
        change(modes.find(([key]) => String(key) === e.target.value)?.[0])
      }
    >
      {fallback != null && (
        <option value="">Auto · {labelFor(fallback)}</option>
      )}
      {modes.map(([key, text]) => (
        <option key={key} value={key}>
          {text}
        </option>
      ))}
    </select>
  )
}

function MarkerForm({
  markers,
  draft,
  plan,
  playhead,
}: {
  markers: Markers
  draft: Draft
  plan: Plan
  playhead: () => number
}) {
  const { event } = draft
  const imported = event && event.id >= 0
  const [caption, setCaption] = useState(
    event ? markers.captions[event.id] ?? event.caption : ''
  )
  const [label, setLabel] = useState(
    event ? markers.labels[event.id] ?? '' : ''
  )
  const [mode, setMode] = useState(
    event ? markers.overrides[event.id] : undefined
  )
  const [when, setWhen] = useState(pacificInput(draft.time))
  const [anchor, setAnchor] = useState(draft.time)
  const range = markerRange(plan)
  const answer =
    event?.answerId &&
    plan.tape.market.answers?.find((a) => a.id === event.answerId)
  const start = Math.max(range.start, (answer && answer.createdTime) || 0)
  const end = range.end
  const original = imported
    ? markers.scores.find((e) => e.id === event.id)?.time
    : undefined
  const options = pacificInstants(when)
  // Keep the original millisecond when editing a caption or using a fill.
  const time = pacificInput(anchor) === when ? anchor : options[0]
  const issue = !Number.isFinite(time)
    ? 'Enter a valid Pacific date and time.'
    : time !== original && (time < start || time > end)
    ? 'Choose a time between ' + stamp(start) + ' and ' + stamp(end) + '.'
    : ''
  const disabled = !caption.trim() || !!issue
  return (
    <form
      className="border-ink-200 space-y-3 rounded-xl border p-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (!disabled) markers.save(time, caption.trim(), label.trim(), mode)
      }}
    >
      <label className="block font-medium">
        Caption
        <input
          type="text"
          className={field + ' mt-1 block w-full'}
          value={caption}
          maxLength={imported ? 105 : 58}
          placeholder="What happened?"
          onChange={(e) => setCaption(e.target.value)}
        />
      </label>
      <label className="block font-medium">
        Chart label{' '}
        <span className="text-ink-500 text-xs font-normal">
          Optional · 19 characters
        </span>
        <input
          type="text"
          aria-label="Chart label"
          className={field + ' mt-1 block w-full'}
          value={label}
          placeholder={compactNote(caption) || 'Automatic'}
          maxLength={19}
          onChange={(e) => setLabel(e.target.value)}
        />
      </label>
      <div>
        <div className="flex items-center justify-between gap-1">
          <label htmlFor="replay-marker-time" className="font-medium">
            Pacific time
          </label>
          <button
            type="button"
            className={action}
            onClick={() => {
              const at = playhead()
              setAnchor(at)
              setWhen(pacificInput(at))
            }}
          >
            Use playhead
          </button>
        </div>
        <input
          id="replay-marker-time"
          className={field + ' block w-full'}
          type="datetime-local"
          value={when}
          step="1"
          onChange={(e) => setWhen(e.target.value)}
        />
        {options.length > 1 && (
          <label className="mt-2 flex items-center justify-between">
            Time zone
            <select
              className={field}
              value={zone(time)}
              onChange={(e) =>
                setAnchor(options.find((t) => zone(t) === e.target.value)!)
              }
            >
              {options.map((t) => (
                <option key={t}>{zone(t)}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {original != null && time !== original && (
        <button
          className="text-primary-600 text-left text-xs"
          type="button"
          onClick={() => {
            setAnchor(original)
            setWhen(pacificInput(original))
          }}
        >
          Restore market time · {stamp(original)}
        </button>
      )}
      {issue && (
        <p role="alert" className="text-scarlet-600 text-xs">
          {issue}
        </p>
      )}
      <label
        htmlFor="replay-marker-timing"
        className="flex items-center justify-between gap-1 font-medium"
      >
        Timing
        <Timing value={mode} change={setMode} fallback={markers.timing} />
      </label>
      <div className="flex items-center justify-end gap-4">
        <button
          className="text-ink-600 min-h-[36px] font-medium"
          type="button"
          onClick={() => markers.setDraft(undefined)}
        >
          Cancel
        </button>
        <button
          className="bg-primary-600 hover:bg-primary-700 min-h-[36px] rounded-lg px-3 font-semibold text-white disabled:opacity-50"
          disabled={disabled}
          type="submit"
        >
          Save marker
        </button>
      </div>
    </form>
  )
}

export function ReplayMarkers({
  markers,
  plan,
  playhead,
  preview,
  showLabels,
}: {
  showLabels: boolean
  markers: Markers
  plan: Plan
  playhead: () => number
  preview: (time: number) => void
}) {
  const { events, selected, hidden, open, draft } = markers
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [open, draft])
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <button
          type="button"
          aria-expanded={open}
          className="flex min-h-[40px] items-center gap-1.5 font-medium"
          onClick={() => markers.setOpen(!open)}
        >
          <TbPencilPlus className="text-ink-500 h-4 w-4" aria-hidden />
          Replay markers{events.length ? ' · ' + selected.length : ''}
          <ChevronDownIcon
            className={'h-4 w-4 ' + (open ? 'rotate-180' : '')}
            aria-hidden
          />
        </button>
        <button
          type="button"
          className={action}
          onClick={() =>
            !draft
              ? markers.edit(playhead())
              : open
              ? markers.setDraft(undefined)
              : markers.setOpen(true)
          }
        >
          {!draft && <PlusIcon className="h-4 w-4" aria-hidden />}
          {draft ? (open ? 'Cancel edit' : 'Resume edit') : 'Add marker'}
        </button>
      </div>
      {(open || draft) && (
        <div hidden={!open} ref={panel} className="space-y-2 pb-2">
          <p className="text-ink-600 text-xs">
            Changes appear in your video only. Closing the creator clears them.
          </p>
          {draft && (
            <MarkerForm
              markers={markers}
              draft={draft}
              plan={plan}
              playhead={playhead}
            />
          )}
          {!draft && (
            <label
              htmlFor="replay-default-timing"
              className="flex items-center justify-between gap-2 font-medium"
            >
              Default timing
              <Timing
                value={markers.timing}
                change={(value) => markers.setTiming(value ?? 0)}
              />
            </label>
          )}
          {!draft && (
            <div className="divide-ink-100 divide-y">
              {events.map((event, i) => {
                const { id, time, price, answer } = event
                const enabled = !hidden.has(id)
                const title = markers.captions[id] || event.caption
                const mode = markers.overrides[id] ?? markers.timing
                const j = plan.chart?.events.indexOf(event) ?? -1
                const brief =
                  j >= 0 && plan.chart && plan.chart.durations[j] < 0.8
                return (
                  <div key={id} className="py-2">
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        aria-label={'Include marker ' + (i + 1)}
                        className="border-ink-300 text-primary-500 focus:ring-primary-500 h-4 w-4 shrink-0 rounded"
                        checked={enabled}
                        onChange={() => markers.toggle(id)}
                      />
                      <button
                        type="button"
                        className="hover:text-primary-600 min-w-0 flex-1 truncate text-left font-medium disabled:opacity-40"
                        title={title}
                        aria-label={'View marker ' + (i + 1)}
                        disabled={!enabled}
                        onClick={() => preview(markerPreview(plan, event))}
                      >
                        {title}
                      </button>
                      <button
                        className={action}
                        type="button"
                        aria-label={'Edit marker ' + (i + 1)}
                        onClick={() => markers.edit(time, event)}
                      >
                        <PencilIcon className="h-4 w-4" aria-hidden />
                        Edit
                      </button>
                      {id < 0 && (
                        <button
                          type="button"
                          className="text-ink-500 hover:text-scarlet-600 min-h-[36px] px-1"
                          aria-label={'Delete marker ' + (i + 1)}
                          onClick={() => markers.remove(id)}
                        >
                          <TrashIcon className="h-4 w-4" aria-hidden />
                        </button>
                      )}
                    </div>
                    <div className="text-ink-600 ml-6 space-y-1 text-xs">
                      <p>
                        {[
                          stamp(time),
                          answer && plainLabel(answer),
                          price != null && eventOdds(plan.tape.market, price),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                      <div className="flex items-center justify-between gap-2">
                        <span>
                          {id < 0
                            ? 'Replay only'
                            : markers.times[id] != null
                            ? 'Retimed note'
                            : 'Market note'}{' '}
                          · {labelFor(mode)}
                        </span>
                        <div className="flex shrink-0 gap-3">
                          {showLabels && (
                            <button
                              className="text-primary-600 py-1 font-medium disabled:opacity-40"
                              type="button"
                              aria-label={'Move label ' + (i + 1)}
                              disabled={!enabled}
                              onClick={() => {
                                markers.setPosition({
                                  id,
                                  height: markers.labelHeights[id],
                                })
                                // Show the neighbors too, before this tag would roll out.
                                const later =
                                  selected[selected.indexOf(event) + 8]
                                const at = later
                                  ? Math.max(event.cursor, later.cursor - 0.01)
                                  : (plan.chart?.base ?? plan).end - 0.04
                                preview(filmTime(plan, at))
                              }}
                            >
                              Move label
                            </button>
                          )}
                          <button
                            className="text-primary-600 py-1 font-medium disabled:opacity-40"
                            type="button"
                            aria-label={'Preview marker ' + (i + 1)}
                            disabled={!enabled}
                            onClick={() => preview(markerPreview(plan, event))}
                          >
                            Preview
                          </button>
                        </div>
                      </div>
                      {brief && (
                        <p>
                          Short gap here. Add a pause to give this marker more
                          time.
                        </p>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// This replaces the transport while editing so the chart and slider are
// visible together, including on phones with a single-column editor.
export function LabelHeight({ markers }: { markers: Markers }) {
  const { position, setPosition, labelHeights, setLabelHeights } = markers
  const slider = useRef<HTMLInputElement>(null)
  useEffect(() => {
    slider.current?.focus({ preventScroll: true })
    slider.current?.scrollIntoView({ block: 'nearest' })
  }, [])
  if (!position) return null
  const { id, height } = position
  const title =
    markers.labels[id] ||
    markers.captions[id] ||
    markers.events.find((e) => e.id === id)?.caption
  const done = () => {
    const next = { ...labelHeights }
    if (height == null) delete next[id]
    else next[id] = height
    setLabelHeights(next)
    setPosition(undefined)
  }
  return (
    <div className="mt-2 text-xs">
      <div className="text-ink-700 flex items-center justify-between gap-2">
        <label className="truncate font-medium" htmlFor="replay-label-height">
          Label height · {title}
        </label>
        <span className="tabular-nums">
          {height == null ? 'Auto' : height + '%'}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-ink-500">Low</span>
        <input
          id="replay-label-height"
          ref={slider}
          type="range"
          min="0"
          max="100"
          step="1"
          aria-label="Label height"
          value={height ?? 100}
          className="accent-primary-600 h-8 min-w-0 flex-1 cursor-pointer"
          onChange={(e) => setPosition({ id, height: Number(e.target.value) })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') done()
          }}
        />
        <span className="text-ink-500">High</span>
        <button
          type="button"
          className="text-primary-600 min-h-[36px] px-1 font-medium"
          onClick={() => setPosition({ id })}
        >
          Reset
        </button>
        <button
          type="button"
          className="bg-primary-600 hover:bg-primary-700 rounded-md px-3 py-2 font-semibold text-white"
          onClick={done}
        >
          Done
        </button>
      </div>
    </div>
  )
}
