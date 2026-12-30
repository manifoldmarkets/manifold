import { useState } from 'react'
import { LuChevronLeft, LuRotateCcw } from 'react-icons/lu'

import {
  PRACTICE_COST,
  PracticeSide,
  practiceQuote,
} from 'common/practice-market'
import { Button } from 'web/components/buttons/button'
import { track } from 'web/lib/service/analytics'
import { GuideExample } from './guide-examples'

export function WelcomeGuide(props: {
  guide: 'a' | 'b'
  variant?: number
  firstBet: boolean
  onBack: () => void
  initialChoice?: PracticeSide
  onNext: (choice?: PracticeSide) => void
  onSkip: () => void
}) {
  const { guide, firstBet, onNext, onSkip, variant = 12 } = props
  const [choice, setChoice] = useState(props.initialChoice)
  const [result, setResult] = useState(props.initialChoice)
  const [cost, setCost] = useState(PRACTICE_COST)
  const [belief, setBelief] = useState(75)
  const yes = practiceQuote('YES', cost)
  const no = practiceQuote('NO', cost)
  const pick = (side: PracticeSide) => {
    setChoice(side)
    setResult(side)
    if (!props.variant) track('welcome practice buy', { side })
  }
  const again = () => {
    setChoice(undefined)
    setResult(undefined)
    setCost(PRACTICE_COST)
    setBelief(75)
  }
  const tree = variant >= 11 && variant <= 13
  const canContinue = guide === 'b' || !!choice || !yes || !no
  return (
    <div className="motion-safe:animate-slide-up-and-fade flex min-h-0 flex-col gap-3 [@media(max-height:730px)]:gap-1">
      <GuideHeader onSkip={onSkip} title="How it works" />
      <div className="-mx-1 min-h-0 space-y-3 overflow-y-auto overscroll-contain px-1 pb-1 [@media(max-height:730px)]:space-y-2">
        {yes && no ? (
          <GuideExample
            variant={variant}
            example={{
              cost,
              yes,
              no,
              choice,
              result,
              pick,
              resolve: setResult,
            }}
            setCost={setCost}
            belief={belief}
            setBelief={setBelief}
          />
        ) : (
          <p role="status">
            That practice price isn’t available. Continue to explore Manifold.
          </p>
        )}
      </div>
      <div className="border-ink-100 shrink-0 space-y-2 border-t pt-3 [@media(max-height:730px)]:pt-1">
        <p className="text-ink-600 text-center text-xs">
          {canContinue
            ? 'Practice only · No mana spent'
            : 'Pick a side to practice · No mana spent'}
        </p>
        <div className="flex items-center justify-between gap-2">
          {tree && <GuideBack onBack={props.onBack} />}
          <Button
            color={tree && !choice && canContinue ? 'indigo-outline' : 'indigo'}
            className="min-h-[44px] flex-1 !rounded-xl !px-1 font-semibold"
            disabled={!canContinue}
            onClick={() => onNext(choice)}
          >
            {firstBet
              ? tree
                ? 'Next'
                : 'Try a real question'
              : guide === 'b'
              ? 'Show me around'
              : 'Continue'}
          </Button>
          {(choice || cost !== PRACTICE_COST || belief !== 75) && (
            <button
              type="button"
              onClick={again}
              className="text-ink-700 hover:text-primary-700 flex min-h-[44px] items-center gap-1.5 rounded-lg px-1 text-sm font-semibold hover:underline"
            >
              <LuRotateCcw aria-hidden className="h-4 w-4" />
              Try again
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export function GuideHeader({
  title,
  onSkip,
}: {
  title: string
  onSkip: () => void
}) {
  return (
    <div className="-mt-3 flex min-h-[44px] shrink-0 items-center justify-between gap-1 pr-10 sm:-mt-5 sm:pr-8">
      <span className="text-primary-700 text-sm font-semibold">{title}</span>
      <button
        type="button"
        className="text-ink-600 hover:text-ink-900 min-h-[44px] rounded-lg px-2 text-sm hover:underline"
        onClick={onSkip}
      >
        Skip guide
      </button>
    </div>
  )
}

export function GuideBack({ onBack }: { onBack: () => void }) {
  return (
    <button
      type="button"
      onClick={onBack}
      className="text-ink-700 hover:text-primary-700 flex min-h-[44px] shrink-0 items-center gap-0.5 rounded-lg text-sm font-semibold hover:underline"
    >
      <LuChevronLeft aria-hidden className="h-4 w-4" /> Back
    </button>
  )
}
