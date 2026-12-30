import dynamic from 'next/dynamic'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { WelcomePick } from 'common/welcome-picks'
import {
  assignedGuide,
  chooseGuide,
  WELCOME_EXPERIMENT,
} from 'common/onboarding'
import { useIsAuthorized, usePrivateUser } from 'web/hooks/use-user'
import { isABTestAssignmentCurrent } from 'web/hooks/use-ab-test'
import { welcome } from 'web/lib/welcome-rollout'
import type { PracticeSide } from 'common/practice-market'
import type { User } from 'common/user'
import { getWelcomeSteps } from 'common/welcome-flow'
import { Button } from 'web/components/buttons/button'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import {
  hasPendingBet,
  isInSignedOutBetTest,
  markWelcomeFinished,
} from 'web/lib/util/signed-out-bet'
import { WelcomeFrame } from './welcome-frame'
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
  pathname: string
  onContractPage: boolean
} & (
  | { user: User; onReplayFinish?: never }
  | { user?: User; onReplayFinish: (tips: boolean) => void }
)) {
  const account = usePrivateUser()
  const authorized = useIsAuthorized()
  const [guide] = useState<'a' | 'b' | undefined>(() =>
    onReplayFinish
      ? chooseGuide(new URLSearchParams(window.location.search).get('guide'))
      : assignedGuide(
          welcome,
          user.createdTime,
          account?.id === user.id ? account.welcomeGuide : undefined
        )
  )
  const enrolled =
    !!guide &&
    !!user &&
    welcome.start !== undefined &&
    user.createdTime >= welcome.start &&
    !onReplayFinish
  const flow = guide ? 'v3-' + guide : 'v2'
  const [open, setOpen] = useState(true)
  const [step, setStep] = useState<'intro' | 'guide' | 'first-bet'>('intro')
  const [practiceChoice, setPracticeChoice] = useState<PracticeSide>()
  const [pendingBet] = useState(hasPendingBet)
  const [inSignedOutBetTest] = useState(() =>
    user ? isInSignedOutBetTest(user.createdTime) : false
  )
  const firstBetStep =
    guide !== 'b' &&
    (!!onReplayFinish ||
      getWelcomeSteps({
        onContractPage,
        hasPendingBet: pendingBet,
        inSignedOutBetTest,
      }).includes('first-bet'))
  const followedTopics = useRef(new Set<string>())
  const [marketsByTopic, setMarketsByTopic] = useState<
    Partial<Record<string, WelcomePick[]>>
  >({})
  const [saving, setSaving] = useState(false)
  const [retryOutcome, setRetryOutcome] = useState<Outcome>()
  const finishing = useRef(false)
  const landed = useRef(false)

  useEffect(() => {
    // A cached account may render before Firebase restores the session.
    if (
      !landed.current &&
      !onReplayFinish &&
      authorized &&
      user &&
      isABTestAssignmentCurrent('user:' + user.id)
    ) {
      landed.current = true
      track('welcome screen: landed', {
        flow,
        ...(enrolled && {
          experiment: WELCOME_EXPERIMENT,
          variant: guide,
          assignmentUnit: 'user',
        }),
        page: pathname,
        ...(guide && { viewport: viewport() }),
        firstBetStep,
      })
    }
    if (firstBetStep) void loadFirstBet().catch(console.error)
  }, [
    firstBetStep,
    pathname,
    flow,
    guide,
    enrolled,
    onReplayFinish,
    authorized,
    user?.id,
  ])

  // Have the first questions ready while the user tries the forecast.
  useEffect(() => {
    if (guide !== 'a' || !firstBetStep || step !== 'guide') return
    let active = true
    void loadFirstBet()
      .then(({ loadWelcomeMarkets }) => loadWelcomeMarkets('Popular', user?.id))
      .then((picks) => {
        if (active && picks.length) setMarketsByTopic({ Popular: picks })
      })
      .catch(console.error)
    return () => {
      active = false
    }
  }, [step, firstBetStep, guide, user?.id])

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
          track('welcome tips requested', {
            flow,
            outcome,
            saved: started?.recorded === true,
          })
        }
        await api('me/update', { shouldShowWelcome: false })
        track('welcome screen: complete', {
          flow,
          ...(enrolled && { experiment: WELCOME_EXPERIMENT, variant: guide }),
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
    [user?.id, flow, guide, enrolled, onReplayFinish]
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
    setStep((previous) =>
      previous === (guide ? 'guide' : 'intro') ? 'first-bet' : previous
    )
  }
  const saveMarkets = useCallback(
    (topic: string, markets: WelcomePick[]) =>
      setMarketsByTopic((previous) => ({ ...previous, [topic]: markets })),
    []
  )

  return (
    <WelcomeFrame
      open={open}
      onClose={
        guide && step !== 'intro' && !saving && !retryOutcome
          ? () => void finish('skipped')
          : undefined
      }
      guide={!!guide}
      disabled={saving && !retryOutcome}
      label={
        step === 'intro'
          ? 'Welcome to Manifold!'
          : step === 'guide'
          ? 'How predictions work'
          : 'Make your first prediction'
      }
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
              active={step === 'intro'}
              {...(user
                ? { user, replay: !!onReplayFinish }
                : { replay: 'preview' as const })}
              onNext={guide ? () => setStep('guide') : onNext}
              onSkip={
                welcome.tips ? () => void finish('skip-to-tips') : undefined
              }
              nextLabel={guide || firstBetStep ? 'Next' : 'Done'}
            />
          </div>
          {guide && step === 'guide' && (
            <WelcomeGuide
              guide={guide}
              variant={onReplayFinish ? 12 : undefined}
              onBack={() => setStep('intro')}
              firstBet={firstBetStep}
              initialChoice={practiceChoice}
              onNext={(choice) => {
                setPracticeChoice(choice)
                void onNext()
              }}
              onSkip={() => void finish('skipped')}
            />
          )}
          {step === 'first-bet' && (
            <>
              <WelcomeFirstBet
                user={user}
                replay={!!onReplayFinish}
                navigation={
                  guide
                    ? {
                        onBack: () => setStep('guide'),
                        onSkip: () => void finish('skipped'),
                      }
                    : undefined
                }
                marketsByTopic={marketsByTopic}
                saveMarkets={saveMarkets}
                followedTopics={followedTopics.current}
                finish={finish}
              />
              {!guide && (
                <div className="border-ink-200 flex shrink-0 justify-end border-t pt-3">
                  <Button
                    color="gray-outline"
                    disabled={saving}
                    onClick={() => finish('skipped')}
                  >
                    Skip for now
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </WelcomeFrame>
  )
}
