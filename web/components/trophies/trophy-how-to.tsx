import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'

import { track } from 'web/lib/service/analytics'
import { HowToSlideshow } from './how-to-slideshow'
import { HowToStep, TrophyHowToContent, getTrophyHowTo } from './trophy-how-tos'

// A short picture guide to earning a starter trophy, for the trophy info
// modal. Renders nothing for trophies without one. With `focus`, it scrolls
// itself into view when it mounts (the How? button under the next trophy).
export function TrophyHowTo(props: {
  trophyId: string
  source?: 'getting started guides'
  focus?: boolean
  className?: string
}) {
  const { trophyId, focus, className } = props
  const howTo = getTrophyHowTo(trophyId)

  useEffect(() => {
    if (!howTo) return
    track('trophies how-to opened', {
      trophyId,
      source: props.source ?? (focus ? 'next trophy' : 'trophy info'),
    })
  }, [trophyId])

  if (!howTo) return null
  return (
    <HowToGuide
      key={trophyId}
      howTo={howTo}
      focus={focus}
      className={className}
    />
  )
}

// The picture guide itself: title, slideshow and step list. Also used outside
// trophies (the create-a-market quest).
export function HowToGuide(props: {
  howTo: TrophyHowToContent
  focus?: boolean
  className?: string
}) {
  const { howTo, focus, className } = props
  const [step, setStep] = useState(0)
  const ref = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!focus) return
    // Wait a frame for the modal panel to lay out. Read the motion setting
    // here: usePrefersReducedMotion starts false on mount.
    const frame = requestAnimationFrame(() => {
      const reducedMotion = window.matchMedia(
        '(prefers-reduced-motion: reduce)'
      ).matches
      ref.current?.scrollIntoView({
        block: 'start',
        behavior: reducedMotion ? 'auto' : 'smooth',
      })
      ref.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label={howTo.title}
      className={clsx(
        'flex w-full scroll-mt-4 flex-col gap-3 text-left outline-none',
        className
      )}
    >
      <h3 className="text-ink-900 m-0 text-base font-semibold">
        {howTo.title}
      </h3>
      <HowToSlideshow steps={howTo.steps} step={step} setStep={setStep} />
      <HowToStepList steps={howTo.steps} step={step} setStep={setStep} />
    </section>
  )
}

function HowToStepList(props: {
  steps: HowToStep[]
  step: number
  setStep: (step: number) => void
}) {
  const { steps, step, setStep } = props
  return (
    <ol className="m-0 flex list-none flex-col gap-1 p-0">
      {steps.map((s, i) => (
        <li key={i}>
          <button
            type="button"
            onClick={() => setStep(i)}
            aria-current={i === step ? 'step' : undefined}
            className={clsx(
              'flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors motion-reduce:transition-none',
              i === step
                ? 'bg-primary-50 text-ink-1000 font-medium'
                : 'text-ink-500 hover:text-ink-700'
            )}
          >
            <span
              className={clsx(
                'flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
                i === step
                  ? 'bg-primary-500 text-white'
                  : 'bg-ink-200 text-ink-600'
              )}
            >
              {i + 1}
            </span>
            <span>{s.caption}</span>
          </button>
        </li>
      ))}
    </ol>
  )
}
