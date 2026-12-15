import {
  arrow,
  autoUpdate,
  FloatingArrow,
  flip,
  offset,
  shift,
  useFloating,
} from '@floating-ui/react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { remainingTips, WelcomeTip } from 'common/onboarding'
import { usePrivateUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'

const messages = {
  bet: 'Pick a side to preview your payout.',
  balance: 'This is your mana to spend on predictions.',
  quests: 'Open your streak to find today’s quests.',
}

type Active = { tip: WelcomeTip; anchor: HTMLElement }

function visible(anchor: HTMLElement) {
  if (!anchor.isConnected || anchor.closest('[inert]')) return false
  const box = anchor.getBoundingClientRect()
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.top < window.innerHeight &&
    box.bottom > 0 &&
    box.left < window.innerWidth &&
    box.right > 0
  )
}

// Watch only while this account has tips left. A buy panel can mount in a
// portal well after page load, and only one of the two navs is visible.
export default function WelcomeTips() {
  const events = usePrivateUser()?.welcomeTips
  const [active, setActive] = useState<Active>()
  const [skipped, setSkipped] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const claimed = useRef(new Set<WelcomeTip>())
  const [error, setError] = useState(false)
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const stopped = skipped || events?.includes('skip')

  useEffect(() => {
    if (stopped || !events) return
    const remaining = remainingTips(events).filter(
      (t) => !claimed.current.has(t)
    )
    if (!active && !remaining.length) return

    const check = () => {
      if (active) {
        if (!visible(active.anchor)) setActive(undefined)
        return
      }
      if (pending.current || document.hidden) return
      const next = remaining
        .map((tip) => ({
          tip,
          anchor: Array.from(
            document.querySelectorAll<HTMLElement>(
              '[data-welcome-tip="' + tip + '"]'
            )
          ).find(visible),
        }))
        .find((t) => t.anchor && !claimed.current.has(t.tip))
      if (!next?.anchor) return
      const { tip, anchor } = next
      pending.current = true
      claimed.current.add(tip)
      void api('record-welcome-tip', { event: tip })
        .then(({ recorded }) => {
          if (alive.current && recorded && visible(anchor)) {
            setActive({ tip, anchor })
            track('welcome tip shown', { tip })
          }
        })
        .catch(console.error)
        .finally(() => {
          pending.current = false
        })
    }
    const observer = new MutationObserver(check)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['inert'],
    })
    window.addEventListener('resize', check)
    document.addEventListener('scroll', check, true)
    document.addEventListener('visibilitychange', check)
    const timer = setTimeout(check, 250)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      window.removeEventListener('resize', check)
      document.removeEventListener('scroll', check, true)
      document.removeEventListener('visibilitychange', check)
    }
  }, [events, active, stopped])

  const arrowRef = useRef<SVGSVGElement>(null)
  const { refs, floatingStyles, context } = useFloating({
    elements: { reference: active?.anchor },
    whileElementsMounted: autoUpdate,
    placement: 'top',
    strategy: 'fixed',
    middleware: [
      offset(14),
      flip(),
      shift({ padding: 8 }),
      arrow({ element: arrowRef, padding: 10 }),
    ],
  })
  if (!active || stopped) return null
  const skip = async () => {
    setSaving(true)
    try {
      await api('record-welcome-tip', { event: 'skip' })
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
      className="bg-canvas-0 text-ink-900 ring-primary-500 z-[70] max-w-[calc(100vw-1rem)] rounded-xl px-4 pt-3 text-sm shadow-lg ring-1"
    >
      <FloatingArrow
        ref={arrowRef}
        context={context}
        className="fill-primary-500"
      />
      <p role="status">{messages[active.tip]}</p>
      {error && <p role="alert">Couldn’t skip tips. Try again.</p>}
      <div className="flex items-center justify-between gap-4">
        <button
          type="button"
          className="text-ink-600 py-3"
          disabled={saving}
          onClick={skip}
        >
          Skip tips
        </button>
        <button
          type="button"
          className="text-primary-600 py-3 font-semibold"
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
    active.anchor.closest('[role="dialog"]') ?? document.body
  )
}
