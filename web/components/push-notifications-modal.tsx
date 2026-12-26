import { Modal } from 'web/components/layout/modal'
import { Col } from 'web/components/layout/col'
import { hasFullBonusAccess, PrivateUser, User } from 'common/user'
import { useEffect, useState } from 'react'
import { Button } from 'web/components/buttons/button'
import { postMessageToNative } from 'web/lib/native/post-message'
import dayjs from 'dayjs'
import { formatMoney } from 'common/util/format'
import { PUSH_NOTIFICATION_BONUS } from 'common/economy'
import {
  PUSH_BONUS_MILESTONE,
  getTrophyPrizeStanding,
  resolveTrophyPrizeTier,
  starterTrophiesLaunched,
} from 'common/trophies'
import {
  MILESTONE_PRIZES,
  applyPrizeStanding,
  totalPrizes,
} from 'common/trophy-prizes'
import { BANNED_TRADING_USER_IDS } from 'common/envs/constants'
import { api } from 'web/lib/api/api'
import { useNativeMessages } from 'web/hooks/use-native-messages'
import { nativeToWebMessageType } from 'common/native-message'
import { MesageTypeMap } from 'common/native-message'
import { useEvent } from 'client-common/hooks/use-event'
import {
  type UserTrophies,
  refreshUserTrophies,
  useUserTrophies,
} from 'web/hooks/use-user-trophies'

export function PushNotificationsModal(props: {
  privateUser: PrivateUser
  user: User
  totalNotifications: number
}) {
  const { privateUser, user, totalNotifications } = props
  const [open, setOpen] = useState(false)
  const [showHowToEnableInSettings, setShowHowToEnableInSettings] =
    useState(false)

  const showEnableSystemNotificationsPrompt = () => {
    postMessageToNative('promptEnablePushNotifications', {})
  }

  const handleNativeMessage = useEvent(
    async (type: nativeToWebMessageType, data: MesageTypeMap[typeof type]) => {
      const { status } =
        data as MesageTypeMap['pushNotificationPermissionStatus']
      if (status === 'undetermined' && privateUser.pushToken) {
        setOpen(true)
      }
    }
  )
  useNativeMessages(['pushNotificationPermissionStatus'], handleNativeMessage)

  useEffect(() => {
    if (privateUser.pushToken) {
      postMessageToNative('tryToGetPushTokenWithoutPrompt', {})
    }
  }, [privateUser.pushToken])

  useEffect(() => {
    if (privateUser.pushToken) return

    // They said 'sure' to our prompt, but they haven't given us system permissions yet
    if (
      privateUser.interestedInPushNotifications &&
      !privateUser.rejectedPushNotificationsOn
    ) {
      showEnableSystemNotificationsPrompt()
      return
    }

    if (privateUser.lastPromptedToEnablePushNotifications) {
      const lastPrompted = new Date(
        privateUser.lastPromptedToEnablePushNotifications
      )
      const diff = dayjs().diff(dayjs(lastPrompted), 'day')
      if (diff < 30) return
    }
    // They said yes to our prompt, but no to the system prompt
    else if (privateUser.rejectedPushNotificationsOn) {
      const lastRejectedSystemPrompt = new Date(
        privateUser.rejectedPushNotificationsOn
      )
      const diff = dayjs().diff(dayjs(lastRejectedSystemPrompt), 'day')
      if (diff < 30) return
    }
    // Undefined if they haven't seen our prompt yet, and false if they said no to our prompt
    else if (privateUser.interestedInPushNotifications === false) {
      const createdOn = new Date(user.createdTime)
      const diff = dayjs().diff(dayjs(createdOn), 'day')
      if (diff < 30) return
    }

    const shouldShowOurNotificationPrompt = totalNotifications >= 10
    const openTimer = setTimeout(() => {
      setOpen(shouldShowOurNotificationPrompt)
    }, 1000)
    return () => clearTimeout(openTimer)
  }, [
    privateUser.pushToken,
    privateUser.interestedInPushNotifications,
    privateUser.rejectedPushNotificationsOn,
  ])

  useEffect(() => {
    if (open) {
      api('me/private/update', {
        lastPromptedToEnablePushNotifications: Date.now(),
      })
    }
  }, [open])

  // Once Getting Started launches, the bonus ends and turning push on earns
  // Stay in the Loop instead.
  const getsTrophy = starterTrophiesLaunched()
  // Wait for a read that started after the prompt opened before showing
  // the amount. A read already in flight may predate a claim.
  const readTrophies = open && getsTrophy && !privateUser.pushToken
  const { trophies, loading, error } = useUserTrophies(
    readTrophies ? user.id : undefined,
    'if-stale',
    Infinity
  )
  // The account whose read, started since the prompt opened, has finished.
  // Keyed by account so another account never uses this one's read.
  const [readFor, setReadFor] = useState<string>()
  useEffect(() => {
    if (!readTrophies) return
    let ignore = false
    refreshUserTrophies(user.id).then(
      () => {
        if (!ignore) setReadFor(user.id)
      },
      () => undefined
    )
    // Closing, a new push token or another account starts over.
    return () => {
      ignore = true
      setReadFor(undefined)
    }
  }, [readTrophies, user.id])

  const bonusEligible =
    hasFullBonusAccess(user) && !getsTrophy && !privateUser.pushToken
  const reward = privateUser.pushToken
    ? 0
    : getsTrophy
    ? shouldHidePushReward({
        trophies,
        loading: loading || readFor !== user.id,
        error,
      })
      ? 0
      : getStayInTheLoopMana(user)
    : bonusEligible
    ? PUSH_NOTIFICATION_BONUS
    : 0

  return (
    <Modal ariaLabel="Enable push notifications" open={open} setOpen={setOpen}>
      <Col className="bg-canvas-0 text-ink-1000 w-full justify-start gap-3 rounded-md px-8 py-6">
        <span className="text-primary-700 mb-2 text-2xl font-semibold">
          Enable push notifications
          {reward > 0 && (
            <>
              , earn{' '}
              <span className={'text-teal-500'}>{formatMoney(reward)}</span>
            </>
          )}
        </span>
        {!showHowToEnableInSettings && (
          <span className={'text-ink-700'}>
            Get the most out of Manifold: replies, breaking market news, and
            direct messages.
          </span>
        )}
        {showHowToEnableInSettings ? (
          <Col className={'justify-between gap-2'}>
            <Col className={'gap-1 text-lg'}>
              <span>1. Go to your settings</span>
              <span>2. Search & tap Manifold</span>
              <span>3. Tap Notifications</span>
              <span>4. Tap Allow Notifications</span>
              {reward > 0 && (
                <span>
                  5. Earn{' '}
                  <span className={'font-semibold text-teal-500'}>
                    {formatMoney(reward)}!
                  </span>
                </span>
              )}
            </Col>
            <Button
              size={'xl'}
              className={'mt-4'}
              color={'indigo-outline'}
              onClick={() => {
                postMessageToNative('tryToGetPushTokenWithoutPrompt', {})
                setOpen(false)
              }}
            >
              Done
            </Button>
          </Col>
        ) : (
          <Col className={'flex-col-reverse justify-between gap-2 sm:flex-row'}>
            <Button
              size={'lg'}
              className={'mt-4 !font-medium'}
              onClick={() => {
                api('update-notif-settings', {
                  type: 'opt_out_all',
                  medium: 'mobile',
                  enabled: true,
                })
                if (privateUser.pushToken) {
                  api('me/private/update', {
                    pushToken: 'delete',
                  })
                }
                setOpen(false)
              }}
              color={'gray-white'}
            >
              No thanks
            </Button>
            <Button
              size={'lg'}
              className={'mt-4'}
              onClick={() => {
                api('update-notif-settings', {
                  type: 'opt_out_all',
                  medium: 'mobile',
                  enabled: false,
                })
                if (!!privateUser.rejectedPushNotificationsOn) {
                  postMessageToNative('tryToGetPushTokenWithoutPrompt', {})
                  setShowHowToEnableInSettings(true)
                  return
                }
                showEnableSystemNotificationsPrompt()
                setOpen(false)
              }}
            >
              <span>
                Enable notifications
                {reward > 0 && (
                  <>
                    {' '}
                    for{' '}
                    <span className={'ml-1 text-teal-400'}>
                      {formatMoney(reward)}
                    </span>
                  </>
                )}
              </span>
            </Button>
          </Col>
        )}
      </Col>
    </Modal>
  )
}

// Hide the amount while loading, after a failed read or without Getting Started
// stats. When in doubt, offering nothing is the safer mistake.
// Also hide it if Stay in the Loop already paid or push reads as on without a
// token. Only the old push bonus transaction does that (see push_enabled in
// starter-trophy-stats), and claim-trophy pays no mana after that bonus.
export function shouldHidePushReward(read: {
  trophies: UserTrophies | undefined
  loading: boolean
  error: Error | undefined
}): boolean {
  const { trophies } = read
  if (read.loading || read.error || !trophies?.starter) return true
  const { trophyId, milestoneId } = PUSH_BONUS_MILESTONE
  const rewarded = trophies.rewarded.some(
    (r) => r.trophyId === trophyId && r.milestoneId === milestoneId
  )
  return rewarded || trophies.starter.pushEnabled > 0
}

// The mana that claiming Stay in the Loop pays this account, by the trophy
// card's rules: none for bots, banned or bonus-blocked accounts.
function getStayInTheLoopMana(user: User) {
  if (user.isBot || BANNED_TRADING_USER_IDS.includes(user.id)) return 0
  const { trophyId, milestoneId } = PUSH_BONUS_MILESTONE
  const prize = MILESTONE_PRIZES[trophyId]?.[milestoneId]
  if (!prize) return 0
  const { mana } = applyPrizeStanding(
    totalPrizes([prize]),
    getTrophyPrizeStanding(
      resolveTrophyPrizeTier({
        entitlements: user.entitlements,
        bonusEligibility: user.bonusEligibility,
      })
    )
  )
  return Number.isFinite(mana) && mana > 0 ? mana : 0
}
