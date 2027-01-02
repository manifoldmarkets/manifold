import { ArrowRightIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { memo, type ReactNode, useEffect, useState } from 'react'

import { getEffectiveTier, User } from 'common/user'
import { track } from 'web/lib/service/analytics'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { Row } from 'web/components/layout/row'
import { formatMoney } from 'common/util/format'
import { Modal } from 'web/components/layout/modal'
import { Col } from 'web/components/layout/col'
import { useRecordLearnStep } from 'web/hooks/use-record-learn-step'
import { dailyStatsClass } from 'web/components/home/daily-stats'
import { InfoTooltip } from '../widgets/info-tooltip'
import {
  BettingStreakModal,
  hasCompletedStreakToday,
  wasStreakFrozenRecently,
} from 'web/components/profile/betting-streak-modal'
import { Title } from 'web/components/widgets/title'
import { ProgressBar } from 'web/components/progress-bar'
import {
  BETTING_STREAK_BONUS_AMOUNT,
  BETTING_STREAK_BONUS_MAX,
} from 'common/economy'
import { QUEST_DETAILS } from 'common/quest'
import {
  getEffectiveBonusMultiplier,
  roundTierBonus,
} from 'common/supporter-config'
import { useQuestStatus } from 'web/hooks/use-quest-status'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { linkClass } from '../widgets/site-link'
import { StreakProgressBar } from '../profile/streak-progress-bar'
import { BonusStandingNotice } from 'web/components/upsell/bonus-standing-notice'
import { AddWidgetPrompt } from 'web/components/home/add-widget-prompt'
import { buttonClass } from 'web/components/buttons/button'
import { CreateMarketHowToModal } from 'web/components/home/create-market-how-to-modal'
import { QuestMembershipNote } from 'web/components/home/quest-membership-note'

const QUEST_STATS_CLICK_EVENT = 'click quest stats button'

export const QuestsOrStreak = memo(function DailyProfit(props: {
  user: User | null | undefined
}) {
  const { user } = props
  const router = useRouter()
  // Draws the flame again when the page is shown again: the day may have ended.
  useIsPageVisible()

  const [showQuestsModal, setShowQuestsModal] = useState(false)

  useEffect(() => {
    if (showQuestsModal) {
      track(QUEST_STATS_CLICK_EVENT)
    }
  }, [showQuestsModal])
  if (!user) return <></>

  const handleQuestsClick = () => {
    setShowQuestsModal(true)
  }

  // Preview mode: ?previewFrozen=true forces frozen state
  const previewFrozen = router.query.previewFrozen === 'true'

  const missingStreak = !hasCompletedStreakToday(user)
  const wasFrozen = previewFrozen || wasStreakFrozenRecently(user)

  // Determine visual state:
  // - Normal (colored): streak completed today
  // - Frozen: streak not completed but freeze was used (or previewFrozen)
  // - Grayscale: streak not completed, no freeze used
  const showFrozen = previewFrozen || (missingStreak && wasFrozen)
  const getStyle = () => {
    if (showFrozen) return ''
    if (!missingStreak) return ''
    return 'grayscale'
  }

  return (
    <>
      <button
        className={clsx('cursor-pointer', dailyStatsClass)}
        onClick={handleQuestsClick}
      >
        <Col className={clsx(getStyle(), 'items-center')}>
          <span>
            {showFrozen ? '🧊' : '🔥'} {user?.currentBettingStreak ?? 0}
          </span>
          <span className="text-ink-600 text-xs">
            {showFrozen ? 'Frozen' : 'Streak'}
          </span>
        </Col>
      </button>
      {showQuestsModal && (
        <QuestsModal
          open={showQuestsModal}
          setOpen={setShowQuestsModal}
          user={user}
          previewFrozen={previewFrozen}
        />
      )}
    </>
  )
})

export function QuestsModal(props: {
  open: boolean
  setOpen: (open: boolean) => void
  user: User
  previewFrozen?: boolean
  fromTrophies?: boolean
}) {
  const { open, setOpen, user, previewFrozen } = props
  const questStatus = useQuestStatus(user, open)
  const [showStreakModal, setShowStreakModal] = useState(false)
  const [showCreateHowTo, setShowCreateHowTo] = useState(false)

  const { totalQuestsCompleted, totalQuests, questToCompletionStatus } =
    questStatus ?? { questToCompletionStatus: null }
  const recordQuests = useRecordLearnStep('quests')
  useEffect(() => {
    if (open && questToCompletionStatus) recordQuests()
  }, [open, questToCompletionStatus, recordQuests])

  if (!questToCompletionStatus)
    return (
      <Modal open={open} setOpen={setOpen} size={'lg'}>
        <LoadingIndicator />
      </Modal>
    )
  const streakStatus = questToCompletionStatus['BETTING_STREAK']
  const shareStatus = questToCompletionStatus['SHARES']
  const createStatus = questToCompletionStatus['MARKETS_CREATED']
  const createThreeStatus = questToCompletionStatus['MARKETS_CREATED_3']

  // Effective tier (account standing + subscription) drives the bonus
  // multiplier. Free: 1x, subscribers higher, flagged/blocked accounts less.
  const effectiveTier = getEffectiveTier(user)
  const questMultiplier = getEffectiveBonusMultiplier(effectiveTier, 'quest')
  const streakMultiplier = getEffectiveBonusMultiplier(effectiveTier, 'streak')

  // Preview the streak bonus for the next-day streak.
  const previewStreakAmount = Math.floor(
    Math.min(
      BETTING_STREAK_BONUS_AMOUNT * (user.currentBettingStreak || 1),
      BETTING_STREAK_BONUS_MAX
    ) * streakMultiplier
  )

  return (
    <Modal open={open} setOpen={setOpen} size={'lg'}>
      <div className="bg-canvas-0 text-ink-1000 rounded-lg p-3">
        <Col className={'mb-6 items-center justify-center gap-2'}>
          <Title className={'!mb-1'}> Your quests</Title>
          {props.fromTrophies && (
            <p className="text-ink-700 max-w-sm text-center text-sm">
              Come back here anytime by tapping <b>Streak</b> on Home. When your
              streak is frozen, tap <b>Frozen</b> instead.
            </p>
          )}
          <span className="text-ink-700 text-sm">
            {`🧭 ${totalQuestsCompleted}/${totalQuests}`} completed
          </span>
          <ProgressBar
            value={totalQuestsCompleted / totalQuests}
            max={1}
            className={'mb-1 w-1/2'}
          />
          <BonusStandingNotice
            tier={effectiveTier}
            kind="quest"
            className="mx-auto max-w-md"
          />
          <QuestMembershipNote tier={effectiveTier} />
        </Col>
        <Col className={'mb-4 gap-6'}>
          <Row className={'text-primary-700 '}>Daily</Row>
          <QuestRow
            emoji={'🔥'}
            title={
              (user.currentBettingStreak ?? 0) > 0
                ? `Continue your ${user.currentBettingStreak}-day prediction streak`
                : 'Make a prediction once per day'
            }
            complete={streakStatus.currentCount >= streakStatus.requiredCount}
            status={`(${streakStatus.currentCount}/${streakStatus.requiredCount})`}
            reward={previewStreakAmount}
            onClick={() => setShowStreakModal(true)}
          />
          {(user?.currentBettingStreak ?? 0) <= 5 && (
            <Row className="-mt-2 w-full px-2 pl-12">
              <StreakProgressBar
                currentStreak={user?.currentBettingStreak ?? 0}
                questMultiplier={streakMultiplier}
              />
            </Row>
          )}
          {questStatus?.topic && (
            <QuestRow
              emoji="🧭"
              title={
                <span className="inline-flex items-center gap-1.5 sm:gap-2">
                  Daily topic
                  <Link
                    href={questStatus.topic.href}
                    aria-label={`Go to ${questStatus.topic.name}`}
                    className="bg-primary-500/10 text-primary-700 hover:bg-primary-500/20 focus-visible:ring-primary-500 inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium focus-visible:ring-2 sm:text-sm"
                    onClick={() => {
                      setOpen(false)
                      track('daily topic quest opened', {
                        topic: questStatus.topic?.name,
                      })
                    }}
                  >
                    <span className="hidden min-[360px]:inline">Go to</span>
                    {questStatus.topic.name}
                    <ArrowRightIcon aria-hidden className="h-3 w-3" />
                  </Link>
                </span>
              }
              complete={questStatus.topic.complete}
              status={`Buy ${formatMoney(
                QUEST_DETAILS.DAILY_TOPIC.requiredCount
              )}+ in one market.${
                questMultiplier > 1 ? ' No membership boost.' : ''
              }`}
              reward={roundTierBonus(
                QUEST_DETAILS.DAILY_TOPIC.rewardAmount *
                  Math.min(1, questMultiplier)
              )}
            />
          )}
          <QuestRow
            emoji={'📤'}
            title={`Share ${shareStatus.requiredCount} market today`}
            complete={shareStatus.currentCount >= shareStatus.requiredCount}
            status={`(${shareStatus.currentCount}/${shareStatus.requiredCount})`}
            reward={Math.floor(
              QUEST_DETAILS.SHARES.rewardAmount * questMultiplier
            )}
            info={
              'Share a question by clicking the "share" button on its page. This copies the URL with your referral tracking info.'
            }
          />
          <Row className={'text-primary-700'}>Weekly</Row>
          <QuestRow
            emoji={'📈'}
            title={`Create a market this week`}
            complete={createStatus.currentCount >= createStatus.requiredCount}
            status={`(${createStatus.currentCount}/${createStatus.requiredCount})`}
            reward={Math.floor(
              QUEST_DETAILS.MARKETS_CREATED.rewardAmount * questMultiplier
            )}
            href={'/create'}
            onHowTo={() => setShowCreateHowTo(true)}
          />
          <QuestRow
            emoji={'🏗️'}
            title={`Create ${createThreeStatus.requiredCount} markets this week`}
            complete={
              createThreeStatus.currentCount >= createThreeStatus.requiredCount
            }
            status={`(${createThreeStatus.currentCount}/${createThreeStatus.requiredCount})`}
            reward={Math.floor(
              QUEST_DETAILS.MARKETS_CREATED_3.rewardAmount * questMultiplier
            )}
            href={'/create'}
          />
          {/* <QuestRow
            emoji={'🙋️'}
            title={`Refer a friend this week`}
            complete={
              referralsStatus.currentCount >= referralsStatus.requiredCount
            }
            status={`(${referralsStatus.currentCount}/${referralsStatus.requiredCount})`}
            reward={QUEST_DETAILS.REFERRALS.rewardAmount}
            info={
              'Just click the share button on a question and your referral code will be added to the link'
            }
            href={'/referrals'}
          /> */}
        </Col>
        <AddWidgetPrompt />
      </div>
      <BettingStreakModal
        isOpen={showStreakModal}
        setOpen={setShowStreakModal}
        currentUser={user}
        previewFrozen={previewFrozen}
      />
      <CreateMarketHowToModal
        open={showCreateHowTo}
        setOpen={setShowCreateHowTo}
      />
    </Modal>
  )
}

const QuestRow = (props: {
  emoji: string
  title: ReactNode
  complete: boolean
  status: string
  reward: number
  info?: string
  href?: string
  onClick?: () => void
  // Shows a How? button that opens a picture guide.
  onHowTo?: () => void
}) => {
  const {
    title,
    complete,
    status,
    reward,
    emoji,
    info,
    href,
    onClick,
    onHowTo,
  } = props
  return (
    <Row className={'justify-between'}>
      <Col>
        <Row className={'gap-4 sm:gap-6'}>
          <span
            className={clsx(
              'text-3xl sm:text-4xl',
              complete ? '' : 'grayscale'
            )}
          >
            {emoji}
          </span>
          <Col>
            <span className={clsx('text-left sm:text-xl')}>
              {href ? (
                <Link className={linkClass} href={href}>
                  {title}
                </Link>
              ) : onClick ? (
                <button className="text-left" onClick={onClick}>
                  {title}
                </button>
              ) : (
                title
              )}
              {info && (
                <InfoTooltip className={'!mb-1 ml-1 !h-4 !w-4'} text={info} />
              )}
              {onHowTo && (
                <button
                  type="button"
                  className={clsx(
                    buttonClass('2xs', 'gray-white'),
                    'ml-2 align-middle'
                  )}
                  onClick={onHowTo}
                >
                  How?
                </button>
              )}
            </span>
            <span
              className={clsx(
                'text-ink-500 text-sm',
                complete && 'text-indigo-500'
              )}
            >
              {complete ? 'Complete!' : status}
            </span>
          </Col>
        </Row>
      </Col>
      <Col className={''}>
        <span
          className={clsx(
            'text-lg sm:text-xl',
            complete ? 'text-teal-600' : 'text-ink-500'
          )}
        >
          +{formatMoney(reward)}
        </span>
      </Col>
    </Row>
  )
}
