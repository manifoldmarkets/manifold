import clsx from 'clsx'
import dynamic from 'next/dynamic'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { BinaryContract } from 'common/contract'
import { WELCOME_V3_ENABLED, chooseGuide } from 'common/onboarding'
import type { User } from 'common/user'
import { getWelcomeSteps } from 'common/welcome-flow'
import { Button } from 'web/components/buttons/button'
import { Modal } from 'web/components/layout/modal'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import {
  hasPendingBet,
  isInSignedOutBetTest,
  markWelcomeFinished,
} from 'web/lib/util/signed-out-bet'
import { WelcomeGuide } from './welcome-guide'
import { WelcomeIntro } from './welcome-intro'

const viewport = () =>
  window.matchMedia('(max-width: 639px)').matches ? 'phone' : 'wide'
const loadFirstBet = () => import('./welcome-first-bet')
const WelcomeFirstBet = dynamic(loadFirstBet, {
  ssr: false,
  loading: () => <p role="status">Loading markets…</p>,
})
type Outcome =
  | 'skip-to-tips'
  | 'tips'
  | 'bet'
  | 'skipped'
  | 'no-markets'
  | 'no-first-bet-step'

export default function WelcomeDialog({
  user,
  pathname,
  onContractPage,
  onReplayFinish,
}: {
  user: User
  pathname: string
  onContractPage: boolean
  onReplayFinish?: (tips: boolean) => void
}) {
  const [guide] = useState(() =>
    WELCOME_V3_ENABLED
      ? chooseGuide(new URLSearchParams(window.location.search).get('guide'))
      : undefined
  )
  const flow = guide ? 'v3-' + guide : 'v2'
  const [open, setOpen] = useState(true)
  const [step, setStep] = useState<'intro' | 'guide' | 'first-bet'>('intro')
  const [pendingBet] = useState(hasPendingBet)
  const [inSignedOutBetTest] = useState(() =>
    isInSignedOutBetTest(user.createdTime)
  )
  const firstBetStep =
    guide !== 'b' &&
    getWelcomeSteps({
      onContractPage,
      hasPendingBet: pendingBet,
      inSignedOutBetTest,
    }).includes('first-bet')
  const followedTopics = useRef(new Set<string>())
  const [marketsByTopic, setMarketsByTopic] = useState<
    Partial<Record<string, BinaryContract[]>>
  >({})
  const [saving, setSaving] = useState(false)
  const [retryOutcome, setRetryOutcome] = useState<Outcome>()
  const finishing = useRef(false)
  const landed = useRef(false)

  useEffect(() => {
    if (!landed.current && !onReplayFinish) {
      landed.current = true
      track('welcome screen: landed', {
        flow,
        page: pathname,
        ...(guide && { viewport: viewport() }),
        firstBetStep,
      })
    }
    if (firstBetStep) void loadFirstBet().catch(console.error)
  }, [firstBetStep, pathname, flow, guide, onReplayFinish])

  // Have the first questions ready while the user tries the forecast.
  useEffect(() => {
    if (guide !== 'a' || !firstBetStep || step !== 'guide') return
    let active = true
    void loadFirstBet()
      .then(({ loadWelcomeMarkets }) => loadWelcomeMarkets('Popular'))
      .then((picks) => {
        if (active && picks.length) setMarketsByTopic({ Popular: picks })
      })
      .catch(console.error)
    return () => {
      active = false
    }
  }, [step, firstBetStep, guide])

  const finish = useCallback(
    async (outcome: Outcome) => {
      if (finishing.current) return
      finishing.current = true
      if (onReplayFinish)
        return onReplayFinish(outcome === 'tips' || outcome === 'skip-to-tips')
      setSaving(true)
      try {
        if (outcome === 'tips' || outcome === 'skip-to-tips') {
          // A failed tip enrolment must never trap someone in Welcome.
          const started = await api('record-welcome-tip', {
            event: 'start',
          }).catch((error) => {
            console.error('Could not start onboarding tips', error)
            return undefined
          })
          track('welcome tips requested', { flow, outcome, saved: !!started })
        }
        await api('me/update', { shouldShowWelcome: false })
        track('welcome screen: complete', {
          flow,
          outcome,
          ...(guide && { viewport: viewport() }),
        })
        setOpen(false)
        markWelcomeFinished(user.id)
      } catch (error) {
        console.error('Could not finish onboarding', error)
        setRetryOutcome(outcome)
        finishing.current = false
        setSaving(false)
      }
    },
    [user.id, flow, guide, onReplayFinish]
  )

  const onNext = async () => {
    if (guide === 'b') return finish('tips')
    if (!firstBetStep) return finish('no-first-bet-step')
    try {
      await loadFirstBet()
    } catch (error) {
      console.error('Could not open the first prediction step', error)
      return finish('no-markets')
    }
    if (!onReplayFinish) track('welcome screen: first bet')
    setStep('first-bet')
  }
  const saveMarkets = useCallback(
    (topic: string, markets: BinaryContract[]) =>
      setMarketsByTopic((previous) => ({ ...previous, [topic]: markets })),
    []
  )

  return (
    <Modal
      open={open}
      setOpen={
        guide && step !== 'intro' && !saving && !retryOutcome
          ? () => void finish('skipped')
          : undefined
      }
      adaptToKeyboard
      closeButtonPosition="inside"
      ariaLabel={
        step === 'intro'
          ? 'Welcome to Manifold!'
          : step === 'guide'
          ? 'How predictions work'
          : 'Make your first prediction'
      }
    >
      <fieldset
        disabled={saving && !retryOutcome}
        className={clsx(
          'bg-canvas-0 text-ink-1000 flex max-h-[calc(var(--modal-viewport-height,100dvh)-var(--modal-top-spacing))] min-w-0 flex-col gap-4 p-4 sm:p-6',
          guide
            ? 'rounded-t-2xl pb-[max(1rem,env(safe-area-inset-bottom))] shadow-xl sm:rounded-2xl'
            : 'rounded-md'
        )}
      >
        {retryOutcome ? (
          <>
            <p role="alert">
              Your signup steps couldn't be saved. Try again to finish.
            </p>
            <Button
              className="self-end"
              loading={saving}
              onClick={() => finish(retryOutcome)}
            >
              Try again
            </Button>
          </>
        ) : (
          <>
            <div
              className={step === 'intro' ? 'flex min-h-0 flex-col' : 'hidden'}
            >
              <WelcomeIntro
                replay={!!onReplayFinish}
                user={user}
                onNext={guide ? () => setStep('guide') : onNext}
                onSkip={guide ? () => void finish('skip-to-tips') : undefined}
                nextLabel={guide || firstBetStep ? 'Next' : 'Done'}
              />
            </div>
            {guide && step === 'guide' && (
              <WelcomeGuide
                guide={guide}
                firstBet={firstBetStep}
                onNext={onNext}
                onSkip={() => void finish('skipped')}
              />
            )}
            {step === 'first-bet' && (
              <>
                <WelcomeFirstBet
                  user={user}
                  marketsByTopic={marketsByTopic}
                  saveMarkets={saveMarkets}
                  followedTopics={followedTopics.current}
                  finish={finish}
                />
                <div className="border-ink-200 flex shrink-0 justify-end border-t pt-3">
                  <Button
                    color="gray-outline"
                    disabled={saving}
                    onClick={() => finish('skipped')}
                  >
                    Skip for now
                  </Button>
                </div>
              </>
            )}
          </>
        )}
      </fieldset>
    </Modal>
  )
}
