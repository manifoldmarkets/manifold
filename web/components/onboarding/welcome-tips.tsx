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
import { useRouter } from 'next/router'
import {
  LuMousePointerClick,
  LuLineChart,
  LuPercent,
  LuSlidersHorizontal,
  LuArrowRight,
  LuWallet,
  LuFlame,
  LuTrendingUp,
} from 'react-icons/lu'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { remainingTips, WelcomeTip, WelcomeTipEvent } from 'common/onboarding'
import { answerFormats } from 'web/components/contract/answer-format-details'
import { usePrivateUser, useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import { beginTipsReplay, endTipsReplay, tipsReplay } from './tips-replay'
import styles from './welcome-tips.module.css'

const messages = {
  market: {
    title: 'Open a market',
    text: 'Each question is a market. Tap the question to see what traders predict.',
    Icon: LuLineChart,
  },
  discover: {
    title: 'A shortcut to betting',
    text: 'Tap here to preview a bet right from the list.',
    Icon: LuMousePointerClick,
  },
  chance: {
    title: 'Chance of Yes',
    text: 'This is how likely traders think the event is. It changes as people trade.',
    Icon: LuPercent,
  },
  sides: {
    title: 'Pick a side',
    text: 'Think the chance is higher? Pick Yes. Lower? Pick No. You’ll see a preview first.',
    Icon: LuTrendingUp,
  },
  bet: {
    title: 'Set your bet',
    text: 'Slide to change how much mana you risk. “To win” includes your stake.',
    Icon: LuSlidersHorizontal,
  },
  ...answerFormats,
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

function anchors(tip: WelcomeTip) {
  const selector = {
    bet: '[data-welcome-order] [data-welcome-tip="bet"]',
    chance: '[data-welcome-page="BINARY"] [data-welcome-tip="chance"]',
    sides:
      '[data-welcome-page="BINARY"] [data-welcome-order] [data-welcome-tip="sides"]',
  }
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      tip === 'chance' || tip === 'sides' || tip === 'bet'
        ? selector[tip]
        : '[data-welcome-tip="' + tip + '"]'
    )
  )
}

function findAnchor(tip: WelcomeTip) {
  const targets = anchors(tip)
  if ((tip === 'linked' || tip === 'independent') && !targets.length) {
    // The persistent format badge ships separately. Without it, use the question.
    const title = document.querySelector<HTMLElement>(
      '[data-welcome-format="' + tip + '"]'
    )
    if (title) targets.push(title)
  }
  if (tip !== 'market') return targets.find(visible)
  // Prefer a fully visible question, never scrolling the feed to pick one.
  let best: HTMLElement | undefined
  for (const target of targets) {
    const rank = Number(target.dataset.welcomeRank)
    if (best && rank >= Number(best.dataset.welcomeRank)) continue
    const box = target.getBoundingClientRect()
    if (
      box.top < 44 ||
      box.bottom > window.innerHeight - 68 ||
      !visible(target)
    )
      continue
    best = target
    if (rank === 0) break
  }
  return best ?? targets.find(visible)
}

function priceTarget({ tip, anchor }: Active) {
  if (tip === 'chance') return anchor
  if (tip === 'sides')
    return anchor
      .closest('[data-welcome-page]')
      ?.querySelector<HTMLElement>('[data-welcome-chance]')
}

function copyFor({ tip, anchor }: Active) {
  const message = messages[tip]
  const chance = anchor.dataset.welcomeChance
  if (tip === 'chance' && chance) {
    const n = Number(chance.replace('%', ''))
    if (Number.isInteger(n) && n > 0 && n < 100)
      return {
        ...message,
        title: chance + ' chance of Yes',
        text:
          'In 100 similar cases, traders would expect Yes about ' +
          n +
          (n === 1 ? ' time.' : ' times.'),
      }
  }
  if (tip === 'sides') {
    const current = priceTarget({ tip, anchor })?.dataset.welcomeChance
    if (current)
      return {
        ...message,
        text:
          'Think the chance is higher than ' +
          current +
          '? Pick Yes. Lower? Pick No. You’ll see a preview.',
      }
  }
  return message
}

// Watch only while this account has tips left. A buy panel can mount in a
// portal well after page load, and only one of the two navs is visible.
const replayStart: readonly WelcomeTipEvent[] = ['start']

export default function WelcomeTips({ replay = false }: { replay?: boolean }) {
  const account = usePrivateUser()
  const user = useUser()
  const owner = user?.id ?? null
  const { pathname } = useRouter()
  const onMarket = pathname === '/[username]/[contractSlug]'
  const onFeed = ['/', '/home', '/feed', '/browse'].includes(pathname)
  useEffect(() => {
    if (replay && !tipsReplay(owner)) beginTipsReplay(owner)
  }, [replay, owner])
  const events = replay
    ? tipsReplay(owner)?.shown ?? replayStart
    : account?.welcomeTips
  const lastMarket = useRef<HTMLElement>()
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
    anchor.classList.add(styles.target)
    anchor.dataset.welcomeActive = ''
    if (active.tip === 'market') lastMarket.current = anchor
    // Following the pointer is as good as pressing Got it. Never intercept
    // the user's click or prevent the target's own action.
    const dismiss = () => setActive(undefined)
    const follow = () => {
      if (active.tip === 'linked' || active.tip === 'independent') {
        // Keep the guide marker until this click has passed through the badge.
        // Otherwise closing the guide can reopen the same text as a tooltip.
        window.setTimeout(() => {
          setActive((current) => (current === active ? undefined : current))
        }, 0)
      } else dismiss()
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !anchor.closest('[role="dialog"]')) dismiss()
    }
    // If a trade changes the displayed price, update the example with it.
    const price = priceTarget(active)
    const observer =
      price &&
      new MutationObserver(() => {
        setActive((prev) => (prev === active ? { ...active } : prev))
      })
    if (price && observer)
      observer.observe(price, { attributeFilter: ['data-welcome-chance'] })
    anchor.addEventListener('click', follow, true)
    document.addEventListener('keydown', escape)
    return () => {
      observer?.disconnect()
      anchor.classList.remove(styles.target)
      delete anchor.dataset.welcomeActive
      anchor.removeEventListener('click', follow, true)
      document.removeEventListener('keydown', escape)
    }
  }, [active, stopped])

  useEffect(() => {
    if (stopped || !events) return
    if (active) pending.current = false
    const remaining = remainingTips([
      ...events,
      ...Array.from(claimed.current),
    ]).filter((tip) => {
      if (tip === 'bet') return true
      if (
        tip === 'linked' ||
        tip === 'independent' ||
        tip === 'chance' ||
        tip === 'sides'
      )
        return onMarket
      if (tip === 'market' || tip === 'discover') return onFeed
      return !onMarket
    })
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
        // Choosing a side directly should always advance to the amount, even
        // if the user didn't dismiss the probability or balance tip first.
        if (
          active.tip !== 'bet' &&
          remaining.includes('bet') &&
          findAnchor('bet')
        ) {
          setActive(undefined)
          return
        }
        if (!visible(active.anchor)) {
          if (active.anchor.isConnected) hiddenTip.current = active
          setActive(undefined)
        }
        return
      }
      if (pending.current) return
      const hidden = hiddenTip.current
      if (hidden && !(remaining.includes('bet') && findAnchor('bet'))) {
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
      // The balance and quest icons mount before the feed. Wait for the
      // question instead of showing a nav tip while the markets are loading.
      const next = () => {
        for (const tip of remaining) {
          if (claimed.current.has(tip)) continue
          const nearby =
            tip === 'discover'
              ? lastMarket.current?.querySelector<HTMLElement>(
                  '[data-welcome-tip="discover"]'
                )
              : undefined
          const anchor = nearby && visible(nearby) ? nearby : findAnchor(tip)
          if (anchor) return { tip, anchor }
          if (tip === 'market') return
        }
      }
      const candidate = next()
      if (!candidate) return
      const { tip, anchor } = candidate
      pending.current = true
      claimed.current.add(tip)
      const impression = replay
        ? Promise.resolve({ recorded: true })
        : api('record-welcome-tip', { event: tip })
      void impression
        .then(({ recorded }) => {
          if (alive.current && recorded && anchor.isConnected) {
            if (tip === 'bet' && !anchor.closest('[role="dialog"]')) {
              const box = anchor.getBoundingClientRect()
              if (box.bottom > window.innerHeight - 160 || box.top < 180)
                anchor.scrollIntoView({ block: 'center', inline: 'nearest' })
            }
            if (replay) tipsReplay(owner)?.shown.push(tip)
            // A user may already have read this tip by tapping its badge
            // before the claim returned. Keep the claim without repeating it.
            if (!anchor.hasAttribute('data-welcome-read')) {
              if (!replay) track('welcome tip shown', { tip })
              setActive({ tip, anchor })
              // Keep the guard until React commits the active tip.
              return
            }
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
  }, [events, active, stopped, attempt, replay, owner, onMarket, onFeed])

  const arrowRef = useRef<SVGSVGElement>(null)
  const { refs, floatingStyles, context } = useFloating({
    // Leave the amount input, rail and payout visible together.
    elements: {
      reference:
        active?.tip === 'bet'
          ? active.anchor.closest<HTMLElement>('[data-welcome-amount]') ??
            active.anchor
          : active?.anchor,
    },
    whileElementsMounted: autoUpdate,
    placement:
      active?.tip === 'market' ||
      active?.tip === 'chance' ||
      active?.tip === 'linked' ||
      active?.tip === 'independent'
        ? 'bottom'
        : 'top',
    strategy: 'fixed',
    // fade-in owns transform even after it finishes. Position via top and left.
    transform: false,
    middleware: [
      offset(14),
      flip({ padding: 8 }),
      shift({ padding: 8, crossAxis: true }),
      arrow({ element: arrowRef, padding: 10 }),
    ],
  })
  if (!active || stopped) return null
  const { title, text, Icon } = copyFor(active)
  const follow =
    active.tip === 'chance'
      ? 'sides'
      : active.tip === 'market'
      ? 'discover'
      : undefined
  const nextTarget =
    follow && !claimed.current.has(follow) && !events?.includes(follow)
      ? (follow === 'discover'
          ? active.anchor.querySelector<HTMLElement>(
              '[data-welcome-tip="discover"]'
            )
          : undefined) ??
        findAnchor(follow) ??
        anchors(follow)[0]
      : undefined
  // The order form can leave only 80px above the question on a short phone.
  const ticket = active.tip === 'bet'
  const skip = async () => {
    setSaving(true)
    try {
      if (!replay) await api('record-welcome-tip', { event: 'skip' })
      else endTipsReplay()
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
              'text-ink-700 mt-0.5 leading-5',
              ticket && '[@media(max-height:680px)]:text-xs'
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
          className="bg-primary-700 hover:bg-primary-800 text-ink-0 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 font-semibold"
          disabled={saving}
          onClick={() => {
            setError(false)
            if (nextTarget && !visible(nextTarget))
              nextTarget.scrollIntoView({ block: 'center', inline: 'nearest' })
            setActive(undefined)
          }}
        >
          {nextTarget ? (
            <>
              Next <LuArrowRight aria-hidden className="h-4 w-4" />
            </>
          ) : (
            'Got it'
          )}
        </button>
      </div>
    </aside>,
    // A portal outside DialogPanel counts as an outside click in Headless UI.
    active.anchor.closest('[data-modal-panel]') ??
      active.anchor.closest('[role="dialog"]') ??
      document.body
  )
}
