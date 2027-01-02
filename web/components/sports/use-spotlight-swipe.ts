import {
  TouchEvent as ReactTouchEvent,
  useEffect,
  useRef,
  useState,
} from 'react'
import { carouselNeighbors, swipeStep } from './board-layout'

const SLIDE_MS = 290
// The side facing the center sits 8px from the card, even as it scales.
export function slideFrame(x: number) {
  const depth = Math.abs(x)
  return {
    transform: `translateX(calc(${x * 97}% + ${x * 8}px)) scale(${
      1 - depth * 0.06
    })`,
    opacity: 1 - depth * 0.34,
  }
}

function slideWidth(el: HTMLDivElement, current: number) {
  return el.children[current].clientWidth * 0.97 + 8
}
type Drag = {
  x: number
  y: number
  started: number
  dx?: number
  sliding: boolean
}

/** Scrub the two real, mounted panels. No copies of links, dialogs or ids. */
export function useSpotlightSwipe(
  enabled: boolean,
  reducedMotion: boolean,
  itemsKey: string,
  current: number,
  count: number,
  pick: (index: number) => void
) {
  const ref = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag>()
  const motion = useRef<Animation[]>([])
  const [pressed, setPressed] = useState(false)
  const stop = () => {
    for (const animation of motion.current) animation.cancel()
    motion.current = []
    ref.current?.removeAttribute('data-sliding')
  }
  const reset = () => {
    drag.current = undefined
    setPressed(false)
  }
  useEffect(() => {
    reset()
    return stop
  }, [enabled, reducedMotion, itemsKey])

  // A tap or timed turn starts at rest. A swipe continues from the finger.
  const slide = (
    index: number,
    step: 1 | -1,
    mode: 'advance' | 'drag' | 'return' = 'advance',
    dx = 0
  ) => {
    stop()
    const el = ref.current
    if (!enabled || !el?.animate || reducedMotion || index === current) return
    const from = Math.min(1, Math.abs(dx) / slideWidth(el, current))
    const to = mode === 'return' ? 0 : 1
    const scrubbing = mode === 'drag'
    const panels = [current, index]
    // The rear card leaves at the far edge and reappears on the other side.
    if (count === 3) panels.push((current - step + count) % count)
    motion.current = panels.map((i, offset) => {
      const frame = (progress: number) => {
        const x =
          offset === 2
            ? progress < 0.5
              ? -1 - progress
              : 2 - progress
            : offset - progress
        return slideFrame(x * step)
      }
      // Never animate the wrapping card across the middle.
      const frames: Keyframe[] = [frame(from)]
      if (offset === 2 && from < 0.5 !== to < 0.5) {
        const midpoint = (0.5 - from) / (to - from)
        const edge = (to > from ? -1.5 : 1.5) * step
        frames.push(
          { ...slideFrame(edge), offset: midpoint },
          { ...slideFrame(-edge), offset: midpoint }
        )
      }
      frames.push(frame(to))
      return el.children[i].animate(frames, {
        duration: SLIDE_MS,
        fill: scrubbing ? 'both' : 'none',
        easing: scrubbing ? 'linear' : 'cubic-bezier(.2,.8,.2,1)',
      })
    })
    // A descendant (including a price) can explicitly restore pointer events.
    // Cover the entire moving surface until it settles, leaving portals alone.
    el.setAttribute('data-sliding', '')
    const first = motion.current[0]
    first.onfinish = () => {
      if (motion.current[0] === first) el.removeAttribute('data-sliding')
    }
  }

  const neighbors = carouselNeighbors(count, current)
  const neighbor = (dx: number) =>
    dx < 0 ? neighbors.next : neighbors.previous
  const finish = (event: ReactTouchEvent, cancel = false) => {
    const start = drag.current
    reset()
    if (!start) return
    // Also suppress synthesized clicks for a tap begun on a moving panel,
    // even if the panel settled before the finger lifted.
    if (event.cancelable && (start.sliding || start.dx !== undefined))
      event.preventDefault()
    if (start.dx === undefined) return
    const step =
      !cancel &&
      event.touches.length === 0 &&
      swipeStep(
        start.dx,
        ref.current?.clientWidth ?? 0,
        event.timeStamp - start.started
      )
    const target = neighbor(start.dx)
    if (target === undefined || !start.dx) return stop()
    if (step) {
      slide(target, step, 'advance', start.dx)
      pick(target)
    } else slide(target, start.dx < 0 ? 1 : -1, 'return', start.dx)
  }

  // React's passive touchmove cannot claim a horizontal gesture. If the
  // browser starts a fling, it can consume the next tap just to stop it.
  // Only prevent that default once the axis is clear. Leave scrolling and
  // multi-touch zoom to the browser.
  useEffect(() => {
    const el = ref.current
    if (!enabled || !el) return
    const onMove = (e: TouchEvent) => {
      const start = drag.current
      if (!start) return
      if (e.touches.length !== 1) {
        stop()
        return reset()
      }
      const dx = e.touches[0].clientX - start.x
      const dy = e.touches[0].clientY - start.y
      if (start.dx === undefined) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return
        if (Math.abs(dx) <= Math.abs(dy)) return reset()
      }
      if (e.cancelable) e.preventDefault()
      const target = neighbor(dx)
      if (target === undefined) {
        start.dx = 0
        return stop()
      }
      if (!start.dx || Math.sign(dx) !== Math.sign(start.dx)) {
        slide(target, dx < 0 ? 1 : -1, 'drag')
        for (const animation of motion.current) animation.pause()
      }
      start.dx = dx
      const fraction = Math.min(1, Math.abs(dx) / slideWidth(el, current))
      for (const animation of motion.current)
        animation.currentTime = SLIDE_MS * fraction
    }
    el.addEventListener('touchmove', onMove, { passive: false })
    return () => el.removeEventListener('touchmove', onMove)
  }, [enabled, itemsKey, current, reducedMotion])

  const handlers = {
    onTouchStart(e: ReactTouchEvent<HTMLDivElement>) {
      // React events from a portalled dialog also bubble through its slide.
      if (!e.currentTarget.contains(e.target as Node)) return
      if (e.touches.length !== 1) {
        stop()
        reset()
        return
      }
      const touch = e.touches[0]
      drag.current = {
        x: touch.clientX,
        y: touch.clientY,
        started: e.timeStamp,
        sliding: e.currentTarget.hasAttribute('data-sliding'),
      }
      setPressed(true)
    },
    onTouchEnd: (e: ReactTouchEvent) => finish(e),
    onTouchCancel: (e: ReactTouchEvent) => finish(e, true),
  }
  return { ref, pressed, slide, handlers: enabled ? handlers : undefined }
}
