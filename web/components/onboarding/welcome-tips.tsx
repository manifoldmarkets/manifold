import {
  arrow,
  autoUpdate,
  FloatingArrow,
  flip,
  offset,
  shift,
  useFloating,
} from '@floating-ui/react'
import clsx from 'clsx'
import {
  LuMousePointerClick,
  LuWallet,
  LuFlame,
  LuTrendingUp,
} from 'react-icons/lu'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { remainingTips, WelcomeTip, WelcomeTipEvent } from 'common/onboarding'
import { usePrivateUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'

const messages = {
  discover: {
    title: 'Try a prediction',
    text: 'Tap here to preview a trade.',
    Icon: LuMousePointerClick,
  },
  bet: {
    title: 'Check your payout',
    text: 'Try changing the amount.',
    Icon: LuTrendingUp,
  },
  balance: {
    title: 'Your mana',
    text: 'This is your spending balance.',
    Icon: LuWallet,
  },
  quests: {
    title: 'Daily quests',
    text: 'Tap your streak to see quests.',
    Icon: LuFlame,
  },
}

type Active = { tip: WelcomeTip; anchor: HTMLElement }

function visible(anchor: HTMLElement) {
  if (!anchor.isConnected || anchor.closest('[inert], [aria-hidden="true"]'))
    return false
  const dialog = document.querySelector('[role="dialog"]:not([inert])')
  if (dialog && !anchor.closest('[role="dialog"]')) return false
  const box = anchor.getBoundingClientRect()
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.top < window.innerHeight - 16 &&
    box.bottom > 16 &&
    box.left < window.innerWidth - 8 &&
    box.right > 8
  )
}

const findAnchor = (tip: WelcomeTip) =>
  Array.from(
    document.querySelectorAll<HTMLElement>('[data-welcome-tip="' + tip + '"]')
  ).find(visible)

// Watch only while this account has tips left. A buy panel can mount in a
// portal well after page load, and only one of the two navs is visible.
const replayStart: readonly WelcomeTipEvent[] = ['start']

export default function WelcomeTips({ replay = false }: { replay?: boolean }) {
  const account = usePrivateUser()
  const events = replay ? replayStart : account?.welcomeTips
  const [active, setActive] = useState<Active>()
  const [skipped, setSkipped] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  // A temporary dialog or a scroll can hide a target. Retain the same
  // impression until it is dismissed or its element is unmounted.
  const hiddenTip = useRef<Active>()
  const claimed = useRef(new Set<WelcomeTip>())
  const [error, setError] = useState(false)
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const [attempt, setAttempt] = useState(0)
  const stopped = skipped || events?.includes('skip')

  useEffect(() => {
    if (!active || stopped) return
    const { anchor } = active
    const halo =
      active.tip === 'bet'
        ? []
        : [
            'outline',
            'outline-2',
            'outline-primary-500',
            'outline-offset-4',
            'rounded-lg',
          ].filter((name) => !anchor.classList.contains(name))
    anchor.classList.add(...halo)
    // Following the pointer is as good as pressing Got it. Never intercept
    // the user's click or prevent the target's own action.
    const dismiss = () => setActive(undefined)
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !anchor.closest('[role="dialog"]')) dismiss()
    }
    anchor.addEventListener('click', dismiss, true)
    document.addEventListener('keydown', escape)
    return () => {
      anchor.classList.remove(...halo)
      anchor.removeEventListener('click', dismiss, true)
      document.removeEventListener('keydown', escape)
    }
  }, [active, stopped])

  useEffect(() => {
    if (stopped || !events) return
    if (active) pending.current = false
    const remaining = remainingTips(
      replay ? [...events, ...Array.from(claimed.current)] : events
    ).filter((t) => !claimed.current.has(t))
    if (!active && !remaining.length && !hiddenTip.current) return

    // Let Headless UI finish removing inert and restoring focus before
    // claiming a tip. An impression belongs to the settled page.
    let ready = !!active
    const check = () => {
      // A backgrounded WebView can report a 1px viewport during resume.
      // It hasn't actually scrolled away from its target.
      if (
        !ready ||
        document.hidden ||
        window.innerHeight <= 1 ||
        window.innerWidth <= 1
      )
        return
      if (active) {
        if (!visible(active.anchor)) {
          if (active.anchor.isConnected) hiddenTip.current = active
          setActive(undefined)
        }
        return
      }
      if (pending.current) return
      const hidden = hiddenTip.current
      if (hidden) {
        // A resize can swap desktop and mobile balance controls.
        // Hand over the same impression without claiming another tip.
        const anchor =
          hidden.tip === 'balance'
            ? findAnchor(hidden.tip) ?? hidden.anchor
            : hidden.anchor
        if (!anchor.isConnected) hiddenTip.current = undefined
        else if (visible(anchor)) {
          hiddenTip.current = undefined
          setActive({ tip: hidden.tip, anchor })
          return
        } else if (!document.querySelector('[role="dialog"]')) return
      }
      const next = remaining
        .map((tip) => ({ tip, anchor: findAnchor(tip) }))
        .find((t) => t.anchor && !claimed.current.has(t.tip))
      if (!next?.anchor) return
      const { tip, anchor } = next
      pending.current = true
      claimed.current.add(tip)
      const impression = replay
        ? Promise.resolve({ recorded: true })
        : api('record-welcome-tip', { event: tip })
      void impression
        .then(({ recorded }) => {
          if (alive.current && recorded && anchor.isConnected) {
            setActive({ tip, anchor })
            if (!replay) track('welcome tip shown', { tip })
            // Keep the guard until React commits the active tip. A mutation
            // between the response and render must not claim the next one.
            return
          }
          pending.current = false
          if (alive.current) setAttempt((value) => value + 1)
        })
        .catch((error) => {
          pending.current = false
          console.error(error)
          if (alive.current) setAttempt((value) => value + 1)
        })
    }
    let frame = 0
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        check()
      })
    }
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['inert', 'aria-hidden'],
    })
    window.addEventListener('resize', check)
    document.addEventListener('scroll', schedule, true)
    document.addEventListener('visibilitychange', check)
    const timer = setTimeout(() => {
      ready = true
      check()
    }, 300)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      window.removeEventListener('resize', check)
      document.removeEventListener('scroll', schedule, true)
      cancelAnimationFrame(frame)
      document.removeEventListener('visibilitychange', check)
    }
  }, [events, active, stopped, attempt, replay])

  const arrowRef = useRef<SVGSVGElement>(null)
  const { refs, floatingStyles, context } = useFloating({
    elements: { reference: active?.anchor },
    whileElementsMounted: autoUpdate,
    placement: active?.tip === 'discover' ? 'bottom' : 'top',
    strategy: 'fixed',
    // fade-in owns transform even after it finishes. Position via top and left.
    transform: false,
    middleware: [
      offset(14),
      flip(),
      shift({ padding: 8, crossAxis: true }),
      arrow({ element: arrowRef, padding: 10 }),
    ],
  })
  if (!active || stopped) return null
  const { title, text, Icon } = messages[active.tip]
  // The order form can leave only 80px above the question on a short phone.
  const ticket = active.tip === 'bet'
  const skip = async () => {
    setSaving(true)
    try {
      if (!replay) await api('record-welcome-tip', { event: 'skip' })
      setSkipped(true)
    } catch {
      setError(true)
    } finally {
      setSaving(false)
    }
  }
  return createPortal(
    <aside
      ref={refs.setFloating}
      style={floatingStyles}
      aria-label="Manifold tip"
      className={clsx(
        'motion-safe:animate-fade-in bg-canvas-0 text-ink-900 ring-primary-500 z-[70] w-72 max-w-[calc(100vw-1rem)] rounded-2xl p-4 text-sm shadow-xl ring-1',
        ticket && '[@media(max-height:680px)]:p-2'
      )}
    >
      <FloatingArrow
        ref={arrowRef}
        context={context}
        className="fill-primary-500"
      />
      <div role="status" className="flex items-start gap-3">
        <span
          className={clsx(
            'bg-primary-500/10 text-primary-600 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl',
            ticket && '[@media(max-height:680px)]:hidden'
          )}
        >
          <Icon aria-hidden className="h-5 w-5" />
        </span>
        <div>
          <p
            className={clsx(
              'font-semibold',
              ticket && '[@media(max-height:680px)]:pl-1'
            )}
          >
            {title}
          </p>
          <p
            className={clsx(
              'text-ink-700 mt-0.5',
              ticket && '[@media(max-height:680px)]:hidden'
            )}
          >
            {text}
          </p>
        </div>
      </div>
      {error && <p role="alert">Couldn’t skip tips. Try again.</p>}
      <div
        className={clsx(
          'mt-3 flex items-center justify-between gap-4',
          ticket && '[@media(max-height:680px)]:mt-0'
        )}
      >
        <button
          type="button"
          className="text-ink-600 px-1 py-2 hover:underline"
          disabled={saving}
          onClick={skip}
        >
          Skip tips
        </button>
        <button
          type="button"
          className="bg-primary-700 text-ink-0 rounded-lg px-4 py-2 font-semibold"
          disabled={saving}
          onClick={() => {
            setError(false)
            setActive(undefined)
          }}
        >
          Got it
        </button>
      </div>
    </aside>,
    // A portal outside DialogPanel counts as an outside click in Headless UI.
    active.anchor.closest('[data-modal-panel]') ??
      active.anchor.closest('[role="dialog"]') ??
      document.body
  )
}
