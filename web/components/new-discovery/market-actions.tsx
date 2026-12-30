import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react'
import {
  DotsHorizontalIcon,
  ExternalLinkIcon,
  HeartIcon,
} from '@heroicons/react/outline'
import clsx from 'clsx'
import { Contract, contractPath, isMultiCpmm } from 'common/contract'
import { formatPercent } from 'common/util/format'
import { useState } from 'react'
import { Sheet, tool, primary } from './browse-controls'
import { quote } from './prices'
import { Source, statusOf } from './public-feed'

type Side = 'Yes' | 'No'
type Props = {
  m: Contract
  now: number
  source: Source
  saved: boolean
  save: () => void
  hide: (slug: string) => void
}
const host = (source: Source) =>
  source === 'dev' ? 'https://dev.manifold.markets' : 'https://manifold.markets'
export const marketUrl = (m: Contract, source: Source) =>
  host(source) +
  contractPath({
    creatorUsername: encodeURIComponent(m.creatorUsername),
    slug: encodeURIComponent(m.slug),
  })
export function MarketMenu({
  m,
  source,
  saved,
  save,
  hide,
}: Omit<Props, 'now'>) {
  return (
    <Popover className="shrink-0">
      <PopoverButton
        aria-label={'More options for ' + m.question}
        title="Save and topics"
        className={clsx(tool, 'text-ink-600 !h-8 w-8')}
      >
        <DotsHorizontalIcon className="h-5 w-5" aria-hidden />
      </PopoverButton>
      <PopoverPanel
        role="region"
        aria-label="Market options"
        anchor={{ to: 'bottom end', gap: 4 }}
        className="bg-canvas-0 text-ink-900 border-ink-200 z-50 max-h-[70dvh] w-[min(18rem,calc(100vw-24px))] overflow-auto rounded-xl border p-2 text-sm shadow-lg"
      >
        {({ close }) => (
          <>
            <button
              aria-pressed={saved}
              className="hover:bg-canvas-50 flex w-full items-center gap-2 rounded-lg p-2 text-left font-semibold"
              onClick={() => {
                close()
                save()
              }}
            >
              <HeartIcon
                className={clsx(
                  'h-5 w-5',
                  saved && 'text-scarlet-700 fill-current'
                )}
                aria-hidden
              />
              {saved ? 'Remove from saved' : 'Save market'}
            </button>
            <a
              href={marketUrl(m, source)}
              className="hover:bg-canvas-50 flex items-center gap-2 rounded-lg p-2"
              target="_blank"
              rel="noreferrer noopener"
            >
              <ExternalLinkIcon className="h-5 w-5" aria-hidden />
              Open on {source === 'dev' ? 'DEV' : 'Manifold'}
            </a>
            {m.boosted && (
              <p className="text-ink-600 px-2 py-1 text-xs">
                Boosted · paid promotion
              </p>
            )}
            {!!m.groupSlugs?.length && (
              <>
                <p className="border-ink-200 text-ink-600 mt-1 border-t px-2 py-1.5 text-xs font-semibold">
                  Topics
                </p>
                {m.groupSlugs.map((s) => (
                  <div key={s} className="flex items-center gap-2">
                    <a
                      className="text-primary-700 min-w-0 flex-1 truncate p-2 hover:underline"
                      href={host(source) + '/topic/' + encodeURIComponent(s)}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      {s.replace(/-default$/, '').replaceAll('-', ' ')}
                    </a>
                    <button
                      className={clsx(tool, 'px-2')}
                      aria-label={'Hide topic ' + s}
                      onClick={() => {
                        close()
                        hide(s)
                      }}
                    >
                      Hide
                    </button>
                  </div>
                ))}
              </>
            )}
          </>
        )}
      </PopoverPanel>
    </Popover>
  )
}

const sides = ['Yes', 'No'] as const
export function BetControl({
  m,
  now,
  source,
  saved,
  save,
  style = 'row',
}: Omit<Props, 'hide'> & { style?: 'row' | 'card' | 'hero' }) {
  const [ticket, setTicket] = useState<{ side?: Side }>()
  if (statusOf(m, now) !== 'Open') return null
  const binary = quote(m, now)
  const poll = m.outcomeType === 'POLL'
  const multi = isMultiCpmm(m)
  const button =
    'border-primary-300 text-primary-700 hover:bg-primary-50 inline-flex h-7 min-w-[42px] shrink-0 items-center justify-center rounded-md border px-1.5 text-xs font-semibold'
  if (m.mechanism === 'perp')
    return (
      <a
        className={button}
        target="_blank"
        rel="noopener noreferrer"
        href={marketUrl(m, source)}
      >
        Trade
      </a>
    )
  if (!multi && !poll && !(m.outcomeType === 'BINARY' && binary)) return null
  const action = poll ? 'Vote' : 'Bet'
  const hero = style === 'hero'
  return (
    <>
      {style !== 'row' && m.outcomeType === 'BINARY' && binary ? (
        <div
          className={hero ? 'grid max-w-md grid-cols-2 gap-3' : 'flex gap-1.5'}
        >
          {sides.map((side) => (
            <button
              key={side}
              aria-haspopup="dialog"
              aria-label={'Bet ' + side + ' on ' + m.question}
              onClick={() => setTicket({ side })}
              className={clsx(
                'flex items-center justify-center font-semibold tabular-nums hover:brightness-110',
                hero
                  ? 'min-h-[46px] gap-2 rounded-xl px-3 text-base'
                  : 'h-8 min-w-[42px] rounded-md px-2 text-xs',
                side === 'Yes'
                  ? hero
                    ? 'text-ink-0 bg-teal-700 dark:bg-teal-800'
                    : 'bg-teal-600/10 text-teal-800'
                  : hero
                  ? 'bg-scarlet-700 text-ink-0 dark:bg-scarlet-800'
                  : 'bg-scarlet-600/10 text-scarlet-800'
              )}
            >
              {side}
              {hero && (
                <span className="font-medium">
                  {formatPercent(side === 'Yes' ? binary.p : 1 - binary.p)}
                </span>
              )}
            </button>
          ))}
        </div>
      ) : (
        <button
          aria-label={action + ' on ' + m.question}
          aria-haspopup="dialog"
          onClick={() => setTicket({})}
          className={button}
        >
          {action}
        </button>
      )}
      {ticket && (
        <PracticeTicket
          m={m}
          source={source}
          now={now}
          side={ticket.side}
          close={() => setTicket(undefined)}
          remember={() => {
            if (!saved) save()
          }}
        />
      )}
    </>
  )
}

// The live action components can sign in, enroll, vote and submit orders.
// This ticket has no order client. It only retains the market in local Saved.
function PracticeTicket({
  m,
  now,
  source,
  side,
  close,
  remember,
}: Pick<Props, 'm' | 'source' | 'now'> & {
  side?: Side
  close: () => void
  remember: () => void
}) {
  const [choices, choose] = useState<string[]>([])
  const [outcome, pick] = useState(side)
  const [amount, setAmount] = useState('10')
  const [done, finish] = useState(false)
  const [expired, expire] = useState(false)
  const poll = m.outcomeType === 'POLL'
  const answers = isMultiCpmm(m)
    ? (m.answers ?? [])
        .filter(
          (a) =>
            !a.resolution &&
            a.text?.trim() &&
            Number.isFinite(a.prob) &&
            a.prob >= 0 &&
            a.prob <= 1
        )
        .sort((a, b) => b.prob - a.prob)
    : []
  const selected = answers.find((a) => a.id === choices[0])
  const p = isMultiCpmm(m) ? selected?.prob : quote(m, now)?.p
  const ranked = poll && m.pollType === 'ranked-choice'
  const multiple = poll && m.pollType === 'multi-select'
  const limit = multiple ? m.maxSelections ?? m.options.length : undefined
  const selections = poll
    ? choices.map((id) => m.options.find((o) => o.id === id)?.text)
    : []
  const select = (id: string) => {
    if (!multiple && !ranked) {
      choose([id])
      if (!poll) pick(undefined)
    } else if (choices.includes(id)) choose(choices.filter((x) => x !== id))
    else if (limit == null || choices.length < limit) choose([...choices, id])
  }
  const validAmount = /^[1-9][0-9]{0,5}$/.test(amount)
  const valid = poll
    ? selections.length > 0 && selections.every(Boolean)
    : !!outcome && p != null && validAmount
  const summary = poll
    ? selections.join(ranked ? ' → ' : ', ')
    : [selected?.text, outcome, 'Ṁ' + amount].filter(Boolean).join(' · ')
  const label = poll ? 'vote' : 'bet'
  return (
    <Sheet title={'Practice ' + label} close={close}>
      <a
        className="hover:text-primary-700 text-ink-1000 text-lg font-bold leading-snug"
        href={marketUrl(m, source)}
        target="_blank"
        rel="noopener noreferrer"
      >
        {m.question} <ExternalLinkIcon className="inline h-4 w-4" aria-hidden />
      </a>
      {done ? (
        <div role="status" className="my-4 text-sm">
          <p className="bg-canvas-50 my-3 rounded-lg p-3 font-semibold">
            {summary}
          </p>
          <p>
            Market added to Saved. This practice {label} didn’t change your
            account or the market.
          </p>
          <button
            className={clsx(primary, 'mt-4 w-full')}
            onClick={(e) => e.currentTarget.closest('dialog')?.close()}
          >
            Done
          </button>
        </div>
      ) : (
        <>
          {ranked && (
            <p className="mt-3 text-sm">
              Pick in order of preference. Tap again to remove a choice.
            </p>
          )}
          {multiple && (
            <p className="mt-3 text-sm">Select up to {limit} options.</p>
          )}
          {(poll || isMultiCpmm(m)) && (
            <div
              role="group"
              aria-label={poll ? 'Vote options' : 'Choose an answer'}
              className="my-3 max-h-[29dvh] overflow-y-auto overscroll-contain"
            >
              {(poll
                ? (m.options ?? []).map((o) => ({
                    id: o.id,
                    text: o.text,
                    // A practice vote never grants access to live results.
                    stat: choices.includes(o.id)
                      ? ranked
                        ? '#' + (choices.indexOf(o.id) + 1)
                        : '✓'
                      : '',
                  }))
                : answers.map((a) => ({
                    id: a.id,
                    text: a.text,
                    stat: formatPercent(a.prob),
                  }))
              ).map((a) => (
                <button
                  key={a.id}
                  aria-pressed={choices.includes(a.id)}
                  disabled={
                    limit != null &&
                    choices.length >= limit &&
                    !choices.includes(a.id)
                  }
                  onClick={() => select(a.id)}
                  className={clsx(
                    'flex min-h-[40px] w-full items-center justify-between gap-3 rounded-lg px-2 py-2 text-left text-sm',
                    choices.includes(a.id)
                      ? 'bg-primary-50 text-primary-700 font-semibold'
                      : 'hover:bg-canvas-50'
                  )}
                >
                  <span className="min-w-0">{a.text}</span>
                  <span className="shrink-0 tabular-nums">{a.stat}</span>
                </button>
              ))}
              {!(poll ? m.options?.length : answers.length) && (
                <p className="py-2 text-sm">
                  No available choices. Open the full market for details.
                </p>
              )}
            </div>
          )}
          {!poll && (
            <>
              <div className="my-3 grid grid-cols-2 gap-2">
                {sides.map((s) => (
                  <button
                    key={s}
                    aria-pressed={outcome === s}
                    disabled={p == null}
                    onClick={() => pick(s)}
                    className={clsx(
                      'h-11 rounded-lg text-sm font-bold tabular-nums disabled:opacity-60',
                      s === 'Yes'
                        ? outcome === s
                          ? 'text-ink-0 bg-teal-700'
                          : 'bg-teal-600/10 text-teal-800'
                        : outcome === s
                        ? 'bg-scarlet-700 text-ink-0'
                        : 'bg-scarlet-600/10 text-scarlet-800'
                    )}
                  >
                    {s} {p != null && formatPercent(s === 'Yes' ? p : 1 - p)}
                  </button>
                ))}
              </div>
              <label className="border-ink-300 flex items-center gap-2 rounded-lg border p-2 text-sm">
                Amount <span className="ml-auto">Ṁ</span>
                <input
                  inputMode="numeric"
                  value={amount}
                  aria-invalid={!validAmount}
                  onChange={(e) => setAmount(e.target.value)}
                  className="bg-canvas-0 w-24 text-right text-base font-bold tabular-nums"
                />
              </label>
              {!validAmount && (
                <p className="text-scarlet-700 mt-1 text-xs" role="alert">
                  Enter a whole amount from Ṁ1 to Ṁ999,999.
                </p>
              )}
              <div className="my-2 grid grid-cols-4 gap-1">
                {[10, 50, 100, 500].map((v) => (
                  <button
                    key={v}
                    className={clsx(
                      tool,
                      'border-ink-200 border',
                      Number(amount) === v && 'bg-primary-50 text-primary-700'
                    )}
                    onClick={() => setAmount(String(v))}
                  >
                    Ṁ{v}
                  </button>
                ))}
              </div>
            </>
          )}
          {expired ? (
            <p className="my-4 text-sm" role="alert">
              This market has closed.
            </p>
          ) : (
            <>
              <p className="text-ink-600 my-3 text-xs">
                Preview only. This saves the market in this browser. No real{' '}
                {label} is submitted.
              </p>
              <button
                disabled={!valid}
                className={clsx(primary, 'w-full disabled:opacity-50')}
                onClick={() => {
                  if (!valid) return
                  if (statusOf(m, Date.now()) !== 'Open') {
                    expire(true)
                    return
                  }
                  remember()
                  finish(true)
                }}
              >
                {poll
                  ? 'Practice vote'
                  : outcome && validAmount
                  ? 'Practice bet · ' + outcome + ' Ṁ' + amount
                  : 'Practice bet'}
              </button>
            </>
          )}
        </>
      )}
    </Sheet>
  )
}
