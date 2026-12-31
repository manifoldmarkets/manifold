import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react'
import {
  DotsHorizontalIcon,
  ExternalLinkIcon,
  HeartIcon,
} from '@heroicons/react/outline'
import clsx from 'clsx'
import { Contract, contractPath, isMultiCpmm } from 'common/contract'
import { formatPercent } from 'common/util/format'
import {
  createContext,
  ReactNode,
  useContext,
  useEffect,
  useState,
} from 'react'
import { ENV } from 'common/envs/constants'
import { auth } from 'web/lib/firebase/users'
import toast, { Toaster } from 'react-hot-toast'
import { AuthContext } from '../auth-context'
import { BetDialog, MultiBetDialog } from '../bet/bet-dialog'
import { Modal, MODAL_CLASS } from '../layout/modal'
import { PollPanel } from '../poll/poll-panel'
import { tool } from './browse-controls'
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
export const host = (source: Source) =>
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

const NativeTickets = createContext(false)

// Native order-book reads use the build's API and Firebase singleton, even
// inside a React auth provider. Never mix a DEV book with public prices.
export function PreviewTickets({
  source,
  children,
}: {
  source: Source
  children: ReactNode
}) {
  const [anonymous, setAnonymous] = useState(false)
  useEffect(() => auth.onAuthStateChanged((user) => setAnonymous(!user)), [])
  const matches =
    source === (ENV === 'DEV' ? 'dev' : 'public') ||
    (process.env.NODE_ENV === 'development' &&
      process.env.NEXT_PUBLIC_LOCAL_ONLY === 'true')
  return (
    <NativeTickets.Provider value={matches && anonymous}>
      {children}
    </NativeTickets.Provider>
  )
}

const sides = ['Yes', 'No'] as const
export function BetControl({
  m,
  now,
  source,
  style = 'row',
}: Pick<Props, 'm' | 'now' | 'source'> & { style?: 'row' | 'card' | 'hero' }) {
  const [ticket, setTicket] = useState<{ side?: Side }>()
  const native = useContext(NativeTickets)
  if (statusOf(m, now) !== 'Open') return null
  const binary = quote(m, now)
  const poll = m.outcomeType === 'POLL'
  const multi =
    m.outcomeType === 'MULTIPLE_CHOICE' && isMultiCpmm(m) && !!m.answers?.length
  const supported = multi || poll || (m.outcomeType === 'BINARY' && binary)
  const button =
    'border-primary-300 text-primary-700 hover:bg-primary-50 inline-flex h-7 min-w-[42px] shrink-0 items-center justify-center rounded-md border px-1.5 text-xs font-semibold'
  // NumericBetPanel can submit without checking the viewer. Leave these
  // specialized tickets on the market page, outside the read-only demo.
  if (
    (supported && !native) ||
    m.mechanism === 'perp' ||
    m.outcomeType === 'NUMBER' ||
    m.outcomeType === 'MULTI_NUMERIC' ||
    m.outcomeType === 'DATE'
  )
    return (
      <a
        className={button}
        aria-label={
          'Open ' +
          m.question +
          ' on ' +
          (source === 'dev' ? 'DEV' : 'Manifold') +
          ' in a new tab'
        }
        target="_blank"
        rel="noopener noreferrer"
        href={marketUrl(m, source)}
      >
        {m.mechanism === 'perp' ? 'Trade' : poll ? 'Vote' : 'Bet'}
      </a>
    )
  if (!supported) return null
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
        <PreviewDialog
          m={m}
          source={source}
          side={ticket.side}
          close={() => setTicket(undefined)}
        />
      )}
    </>
  )
}

// Use the site's dialogs as-is. An unresolved auth context keeps real users
// out of the ticket and skips the signed-out bet-press experiment (null).
// The preview pages restrict network access to reads as a second boundary.
function PreviewDialog({
  m,
  source,
  side,
  close,
}: Pick<Props, 'm' | 'source'> & {
  side?: Side
  close: () => void
}) {
  const dialog = {
    open: true,
    setOpen: (open: boolean) => {
      if (!open) {
        toast.remove('preview')
        close()
      }
    },
    trackingLocation: 'browse preview',
    initialOutcome:
      side === 'No'
        ? ('NO' as const)
        : side === 'Yes'
        ? ('YES' as const)
        : undefined,
  }
  const readOnly = () =>
    toast('Read-only preview. Sign-in, bets and votes are off.', {
      id: 'preview',
    })
  return (
    <AuthContext.Provider value={undefined}>
      <Toaster />
      <div
        className="contents"
        onSubmitCapture={(event) => {
          event.stopPropagation()
          event.preventDefault()
          readOnly()
        }}
        onClickCapture={(event) => {
          // Portal events still reach this boundary. Route the title to
          // the selected market source instead of the deployment's domain.
          const target = event.target
          if (!(target instanceof Element)) return
          if (target.closest('a')) {
            event.stopPropagation()
            event.preventDefault()
            window.open(marketUrl(m, source), '_blank', 'noopener,noreferrer')
          } else if (
            /^sign up to /i.test(
              target.closest('button')?.textContent?.trim() ?? ''
            )
          ) {
            event.stopPropagation()
            event.preventDefault()
            readOnly()
          }
        }}
      >
        {m.outcomeType === 'BINARY' ? (
          <BetDialog {...dialog} contract={m} />
        ) : m.outcomeType === 'POLL' ? (
          <Modal
            open
            setOpen={dialog.setOpen}
            size="md"
            className={MODAL_CLASS}
            ariaLabel={'Vote on ' + m.question}
          >
            <div
              onClickCapture={(e) => {
                e.stopPropagation()
                e.preventDefault()
                readOnly()
              }}
            >
              <PollPanel contract={m} />
            </div>
          </Modal>
        ) : m.outcomeType === 'MULTIPLE_CHOICE' && isMultiCpmm(m) ? (
          <MultiBetDialog {...dialog} contract={m} />
        ) : null}
      </div>
    </AuthContext.Provider>
  )
}
