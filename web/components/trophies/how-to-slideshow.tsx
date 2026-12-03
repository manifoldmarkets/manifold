import clsx from 'clsx'
import { range } from 'lodash'
import { useEffect } from 'react'

import { usePrefersReducedMotion } from 'web/hooks/use-prefers-reduced-motion'
import {
  HOW_TO_IMAGE_HEIGHT,
  HOW_TO_IMAGE_WIDTH,
  HowToStep,
} from './trophy-how-tos'

const STEP_MS = 2500

// Screenshots that step through a how-to, with a pulsing ring over the control
// to press. Advances on its own unless the device asks for less motion; a tap
// on the picture or a dot moves it by hand.
export function HowToSlideshow(props: {
  steps: HowToStep[]
  step: number
  setStep: (step: number) => void
}) {
  const { steps, step, setStep } = props
  const reducedMotion = usePrefersReducedMotion()
  const count = steps.length

  // Any change of step, by hand or not, restarts the timer.
  useEffect(() => {
    if (reducedMotion || count < 2) return
    const timer = setTimeout(() => setStep((step + 1) % count), STEP_MS)
    return () => clearTimeout(timer)
  }, [step, count, reducedMotion])

  return (
    <div className="flex flex-col items-center gap-1">
      <button
        type="button"
        aria-label="Next step"
        onClick={() => setStep((step + 1) % count)}
        className="border-ink-200 bg-canvas-50 relative aspect-[13/16] h-[min(38vh,24rem)] max-w-full overflow-hidden rounded-xl border shadow-sm"
      >
        {steps.map((s, i) => (
          <HowToSlide key={i} step={s} active={i === step} />
        ))}
      </button>
      <StepDots count={count} step={step} setStep={setStep} />
    </div>
  )
}

function HowToSlide(props: { step: HowToStep; active: boolean }) {
  const { step, active } = props
  return (
    <div
      aria-hidden={!active}
      className={clsx(
        'absolute inset-0 transition-opacity duration-500 motion-reduce:transition-none',
        active ? 'opacity-100' : 'opacity-0'
      )}
    >
      <img
        src={step.image}
        alt={step.caption}
        width={HOW_TO_IMAGE_WIDTH}
        height={HOW_TO_IMAGE_HEIGHT}
        decoding="async"
        draggable={false}
        className="h-full w-full object-cover object-top"
      />
      {active && <TapRing x={step.tap.x} y={step.tap.y} />}
    </div>
  )
}

function TapRing(props: { x: number; y: number }) {
  const { x, y } = props
  return (
    <span
      className="pointer-events-none absolute h-8 w-8 -translate-x-1/2 -translate-y-1/2"
      style={{ left: `${x}%`, top: `${y}%` }}
    >
      <span className="bg-primary-500/30 absolute inset-0 rounded-full motion-safe:animate-ping" />
      <span className="border-primary-500 bg-primary-500/10 absolute inset-0 rounded-full border-[3px] ring-2 ring-white" />
    </span>
  )
}

function StepDots(props: {
  count: number
  step: number
  setStep: (step: number) => void
}) {
  const { count, step, setStep } = props
  if (count < 2) return null
  return (
    <div className="flex items-center">
      {range(count).map((i) => (
        <button
          key={i}
          type="button"
          aria-label={`Step ${i + 1}`}
          aria-current={i === step ? 'step' : undefined}
          onClick={() => setStep(i)}
          className="p-1.5"
        >
          <span
            className={clsx(
              'block h-2 rounded-full transition-all motion-reduce:transition-none',
              i === step ? 'bg-primary-500 w-5' : 'bg-ink-300 w-2'
            )}
          />
        </button>
      ))}
    </div>
  )
}
