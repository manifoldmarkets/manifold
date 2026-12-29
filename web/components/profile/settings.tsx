import dayjs from 'dayjs'
import Link from 'next/link'
import toast from 'react-hot-toast'
import { AiOutlineCopy } from 'react-icons/ai'
import { copyToClipboard } from 'web/lib/util/copy'
import { Button } from '../buttons/button'
import { ConfirmationButton } from '../buttons/confirmation-button'
import { Col } from '../layout/col'
import { Modal } from '../layout/modal'
import { Row } from '../layout/row'
import { InfoTooltip } from '../widgets/info-tooltip'
import { Input } from '../widgets/input'
import ShortToggle from '../widgets/short-toggle'
import { Title } from '../widgets/title'
import { APIError } from 'common/api/utils'
import { isIdentityVerified, PrivateUser, User } from 'common/user'
import { useEffect, useState } from 'react'
import { generateNewApiKey } from 'web/lib/api/api-key'
import { api } from 'web/lib/api/api'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useStartIdentityVerification } from 'web/hooks/use-start-identity-verification'
import { DeleteYourselfButton } from './delete-yourself'
import { capitalize } from 'lodash'
import { ENV_CONFIG, isAdminId, TRADE_TERM } from 'common/envs/constants'
import { useNativeInfo } from '../native-message-provider'
import { postMessageToNative } from 'web/lib/native/post-message'
import { useRouter } from 'next/router'
import { ModActionTag } from '../moderation/mod-action'

export const AccountSettings = (props: {
  user: User
  privateUser: PrivateUser
}) => {
  const { user, privateUser } = props

  const [betWarnings, setBetWarnings] = useState(!user.optOutBetWarnings)
  const [savingBetWarnings, setSavingBetWarnings] = useState(false)
  const [appUrl, setAppUrl] = useState('https://' + ENV_CONFIG.domain)
  const isAdmin = isAdminId(user.id)
  const { isNative } = useNativeInfo()

  const sendAppUrl = async () => {
    postMessageToNative('setAppUrl', { appUrl })
    return
  }

  return (
    <Col className="gap-5">
      {/* Optional KYC entry point for anyone not yet identity-verified — it only
          unlocks prize drawings and early commenting, so it's never pushed. */}
      {!isIdentityVerified(user) && <IdentityVerificationSetting />}
      <div>
        <label className="mb-1 block">
          {capitalize(TRADE_TERM)} warnings{' '}
          <InfoTooltip
            text={`Warnings before you place a ${TRADE_TERM} that is either 1. a large portion of your balance, or 2. going to move the probability by a large amount`}
          />
        </label>
        <ShortToggle
          on={betWarnings}
          setOn={async (enabled) => {
            // One save at a time, so a failure goes back to what was saved.
            // Not `disabled`: that would drop the keyboard focus.
            if (savingBetWarnings) return
            setBetWarnings(enabled)
            setSavingBetWarnings(true)
            try {
              await api('me/update', { optOutBetWarnings: !enabled })
            } catch (e) {
              console.error(e)
              setBetWarnings(!enabled)
              toast.error(
                `Couldn't save ${TRADE_TERM} warnings. Please try again.`
              )
            } finally {
              setSavingBetWarnings(false)
            }
          }}
        />
      </div>

      <div>
        <div className="mb-1">Notifications & Emails </div>
        <Link href="/notifications?tab=settings">
          <Button>Edit settings</Button>
        </Link>
      </div>
      {isAdmin && isNative && (
        <div>
          Native url <ModActionTag admin />
          <Input value={appUrl} onChange={(e) => setAppUrl(e.target.value)} />
          <Button onClick={sendAppUrl}>Send</Button>
        </div>
      )}
      <ApiKeySetting privateUser={privateUser} />
      {!user.isBot && (
        <div>
          <div className="mb-1">Bot status</div>
          <MarkSelfAsBotButton user={user} />
        </div>
      )}
      <div>
        <div className="mb-1">Delete Account </div>
        <div className="flex  items-center  ">
          <DeleteYourselfButton username={user.username} />
        </div>
      </div>
    </Col>
  )
}

// Keys are stored only as hashes, so a key is shown once, right after it's
// made. Before that, the page can only say whether one exists.
function ApiKeySetting(props: { privateUser: PrivateUser }) {
  const { privateUser } = props
  const { data: status, refresh } = useAPIGetter('me/api-key', {})
  const [newKey, setNewKey] = useState<string>()
  const [creating, setCreating] = useState(false)
  const hasKey = status?.createdTime !== undefined

  // Only "New key", after its warning, may replace an existing key.
  const createKey = async (replace: boolean) => {
    setCreating(true)
    try {
      let key: string
      try {
        key = await generateNewApiKey(replace)
      } catch (e) {
        console.error(e)
        toast.error(
          e instanceof APIError && e.code === 409
            ? e.message
            : "Couldn't make a new key. Try again."
        )
        refresh()
        return false
      }
      setNewKey(key)
      refresh()
      // The Twitch bot used the old key.
      if (privateUser.twitchInfo) {
        await api('save-twitch', { twitchInfo: { needsRelinking: true } })
      }
      return true
    } finally {
      setCreating(false)
    }
  }

  return (
    <div>
      <div className="mb-1">API key</div>
      {newKey ? (
        <Col className="gap-2">
          <Row className="items-stretch gap-3">
            <Input type="text" value={newKey} readOnly className="w-24 grow" />
            <Button
              aria-label="Copy API key"
              color="indigo"
              onClick={() => {
                copyToClipboard(newKey)
                toast.success('Copied to clipboard')
              }}
            >
              <AiOutlineCopy className="h-5 w-5" />
            </Button>
          </Row>
          <div className="text-ink-600 text-sm">
            Copy your key now. You won't be able to see it again.
          </div>
        </Col>
      ) : (
        <Row className="flex-wrap items-center gap-3">
          {status && (
            <div className="text-ink-600 text-sm">
              {hasKey
                ? `You have a key, made ${dayjs(status.createdTime).format(
                    'MMM D, YYYY'
                  )}.`
                : "You don't have a key yet."}
            </div>
          )}
          {hasKey ? (
            <ConfirmationButton
              openModalBtn={{ label: 'New key', color: 'red', size: 'sm' }}
              submitBtn={{
                label: 'Make new key',
                color: 'red',
                isSubmitting: creating,
              }}
              onSubmitWithSuccess={() => createKey(true)}
            >
              <Col>
                <Title>Make a new key?</Title>
                <div>
                  Your current key stops working within a minute, along with
                  every app or bot that uses it.
                  {privateUser.discordId &&
                    ' Discord gets unlinked too, so link it again if you use it.'}
                </div>
              </Col>
            </ConfirmationButton>
          ) : (
            <Button
              size="sm"
              loading={creating}
              disabled={creating || !status}
              onClick={() => createKey(false)}
            >
              Create key
            </Button>
          )}
        </Row>
      )}
    </div>
  )
}

function IdentityVerificationSetting() {
  const {
    start: handleVerify,
    loading,
    error,
  } = useStartIdentityVerification(
    'identity verification: started from settings'
  )

  return (
    <div>
      <div className="mb-1">Identity Verification</div>
      <div className="text-ink-600 mb-2 text-sm">
        Optional. Verifying lets you enter prize drawings and comment before
        your account is a week old.
      </div>
      {error && <div className="text-scarlet-500 mb-2 text-sm">{error}</div>}
      <Button onClick={handleVerify} loading={loading} disabled={loading}>
        Verify Identity
      </Button>
    </div>
  )
}

function MarkSelfAsBotButton(props: { user: User }) {
  const { user } = props
  const router = useRouter()
  const [showModal, setShowModal] = useState(false)
  const [countdown, setCountdown] = useState(10)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!showModal) {
      setCountdown(10)
      return
    }
    if (countdown <= 0) return
    const timer = setTimeout(() => setCountdown(countdown - 1), 1000)
    return () => clearTimeout(timer)
  }, [showModal, countdown])

  const handleConfirm = async () => {
    setSubmitting(true)
    try {
      await api('set-bot-status', { userId: user.id, isBot: true })
      toast.success('Account marked as bot')
      router.reload()
    } catch (e: any) {
      toast.error(e.message ?? 'Failed to update bot status')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      <Button color="yellow" size="xs" onClick={() => setShowModal(true)}>
        Mark my account as a bot
      </Button>
      <Modal open={showModal} setOpen={setShowModal} size="md">
        <Col className="bg-canvas-0 gap-4 rounded-xl p-6">
          <Title className="!mb-0">Mark account as bot</Title>
          <div className="text-ink-700 space-y-3 text-sm leading-relaxed">
            <p>
              This will <b>permanently</b> mark your account as a bot. This
              action <b>cannot be undone</b> without contacting a moderator.
            </p>
            <p className="font-semibold">Bot accounts:</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>Display a "Bot" badge next to your name</li>
              <li>
                Are excluded from leagues and placed in the Silicon division
              </li>
              <li>
                Do not count toward unique bettor bonuses for market creators
              </li>
              <li>Are excluded from importance score calculations</li>
              <li>Cannot earn bettor bonuses for other users</li>
            </ul>
            <p>
              Only do this if your account is operated by an automated system
              (trading bot, API script, etc.), not a human.
            </p>
          </div>
          <Row className="mt-2 justify-end gap-3">
            <Button color="gray" onClick={() => setShowModal(false)}>
              Cancel
            </Button>
            <Button
              color="red"
              disabled={countdown > 0 || submitting}
              loading={submitting}
              onClick={handleConfirm}
            >
              {countdown > 0
                ? `I understand (${countdown}s)`
                : 'Mark as bot permanently'}
            </Button>
          </Row>
        </Col>
      </Modal>
    </>
  )
}
