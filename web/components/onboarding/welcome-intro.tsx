import Image from 'next/image'
import { useRouter } from 'next/router'
import { FormEvent, useRef, useState } from 'react'

import { TRADE_TERM } from 'common/envs/constants'
import { WELCOME_V3_ENABLED } from 'common/onboarding'
import type { User } from 'common/user'
import { cleanDisplayName, cleanUsername } from 'common/util/clean-username'
import { randomString } from 'common/util/random'
import {
  isPermanentReferralError,
  normalizeReferrerInput,
} from 'common/welcome-flow'
import { Button } from 'web/components/buttons/button'
import { Input } from 'web/components/widgets/input'
import { useDisplayUserById } from 'web/hooks/use-user-supabase'
import { APIError, updateUser } from 'web/lib/api/api'
import {
  canSetReferrer,
  clearCachedReferralInfo,
  getCachedReferralInfo,
  sendReferral,
  writeReferralInfo,
} from 'web/lib/firebase/users'
import { track } from 'web/lib/service/analytics'
import { WelcomePitch } from './welcome-social'
import { WelcomeReview, welcomeNumber } from './welcome-review'

export function WelcomeIntro({
  user,
  onNext,
  nextLabel,
  onSkip,
  replay,
  active = true,
}: {
  active?: boolean
  onNext: () => void | Promise<void>
  nextLabel: string
  onSkip?: () => void
} & ({ user: User; replay?: boolean } | { replay: 'preview'; user?: never })) {
  const router = useRouter()
  const comparing =
    WELCOME_V3_ENABLED && !!replay && router.pathname === '/browse'
  const reviewing = comparing && router.query.review === '1'
  const version = welcomeNumber(comparing ? router.query.welcome : undefined)
  const savedIdentity = useRef<{ name: string; username?: string }>({
    name: user?.name ?? '',
    username: user?.username,
  })
  const nameSave = useRef<Promise<string | undefined>>(
    Promise.resolve(undefined)
  )
  const [name, setName] = useState(user?.name ?? '')
  const [cached] = useState(() =>
    replay === 'preview' ? undefined : getCachedReferralInfo()
  )
  const savedReferrer = useDisplayUserById(user?.referredByUserId)
  // An inferred creator isn't an invitation. Preserve the original
  // attribution window unless the user explicitly edits or clears it.
  const prefilled = !!cached?.explicit
  const [referrer, setReferrer] = useState(prefilled ? cached.username : '')
  const [touched, setTouched] = useState(false)
  const [expanded, setExpanded] = useState(prefilled && !WELCOME_V3_ENABLED)
  const [referralSent, setReferralSent] = useState(false)
  const [referralError, setReferralError] = useState('')
  const [nameError, setNameError] = useState('')
  const [busy, setBusy] = useState(false)

  const persistName = async (newName: string) => {
    if (
      newName === savedIdentity.current.name &&
      savedIdentity.current.username
    )
      return savedIdentity.current.username
    if (newName !== savedIdentity.current.name) {
      await updateUser({ name: newName })
      savedIdentity.current = { name: newName }
    }
    const cleaned = cleanUsername(newName)
    let username: string
    try {
      username = (await updateUser({ username: cleaned })).username
    } catch (error) {
      console.error(error)
      username = (
        await updateUser({ username: cleaned.slice(0, 20) + randomString(5) })
      ).username
    }
    savedIdentity.current = { name: newName, username }
    return username
  }

  // Blur and submit can happen in the same click. Save edits in order so the
  // referral sees the final username, including a fallback from an earlier save.
  const saveName = () => {
    const newName = cleanDisplayName(name) || 'User'
    setName(newName)
    const result = nameSave.current.then(() => persistName(newName))
    nameSave.current = result.catch(() => undefined)
    return result
  }

  const saveReferral = async (ownUsername: string) => {
    if (!user || referralSent || !canSetReferrer(user)) return true
    // Merely displaying a cached creator must never turn it into a paid invite.
    if (!cached?.explicit && !touched) return true
    const username = normalizeReferrerInput(referrer)
    const report = (
      result: 'ok' | 'self' | 'not-found' | 'error' | 'cleared'
    ) => track('onboarding referral entered', { result, prefilled })
    const currentReferral = getCachedReferralInfo()
    if (!username) {
      if (
        (WELCOME_V3_ENABLED ? currentReferral : currentReferral?.explicit) &&
        (prefilled || touched)
      ) {
        clearCachedReferralInfo()
        report('cleared')
      }
      return true
    }

    if (username.toLowerCase() === ownUsername.toLowerCase()) {
      setReferralError("You can't refer yourself")
      report('self')
      return false
    }

    const contractId =
      currentReferral?.explicit && currentReferral.username === username
        ? currentReferral.contractId
        : undefined
    try {
      await sendReferral(username, contractId)
      setReferralSent(true)
      report('ok')
    } catch (error) {
      if (error instanceof APIError && isPermanentReferralError(error.code)) {
        if (error.code === 404) {
          setReferralError(
            `We couldn't find @${username}. Check the spelling, or leave it blank.`
          )
          report('not-found')
          return false
        }
        if (getCachedReferralInfo()?.username === username)
          clearCachedReferralInfo()
      } else {
        writeReferralInfo(username, { explicitReferrer: username, contractId })
      }
      console.error('Could not send onboarding referral', error)
      report('error')
    }
    return true
  }

  const submit = async (event: FormEvent, skip = false) => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setNameError('')
    setReferralError('')
    try {
      if (replay) {
        if (skip && onSkip) onSkip()
        else await onNext()
        return
      }
      const ownUsername = await saveName()
      if (await saveReferral(ownUsername)) {
        if (skip && onSkip) onSkip()
        else await onNext()
      } else {
        // A bad invitation can fail before the user opens the editor.
        setExpanded(true)
      }
    } catch (error) {
      console.error('Could not save onboarding name', error)
      setNameError("We couldn't save your name. Please try again.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      onSubmit={submit}
      className={
        WELCOME_V3_ENABLED
          ? 'flex min-h-0 flex-col gap-4 [@media(max-height:630px)]:gap-2'
          : 'flex min-h-0 flex-col gap-4'
      }
    >
      {WELCOME_V3_ENABLED && (
        <div
          className={
            onSkip
              ? '-mt-3 flex shrink-0 items-center justify-between sm:-mt-5'
              : 'flex shrink-0 items-center justify-between'
          }
        >
          <Image
            src="/logo.svg"
            alt=""
            width={44}
            height={44}
            className="dark:brightness-150"
          />
          {onSkip && (
            <button
              type="button"
              onClick={(event) => void submit(event, true)}
              className="text-ink-700 min-h-[44px] px-2 text-right text-sm font-medium hover:underline"
              disabled={busy}
            >
              Skip guide
              <span className="text-ink-600 block text-xs font-normal">
                Show tips on the site
              </span>
            </button>
          )}
        </div>
      )}
      <div
        className={
          WELCOME_V3_ENABLED
            ? 'min-h-0 space-y-4 overflow-y-auto [@media(max-height:630px)]:space-y-2'
            : 'min-h-0 space-y-4 overflow-y-auto'
        }
      >
        {WELCOME_V3_ENABLED ? (
          <WelcomePitch active={active} variant={version} review={reviewing} />
        ) : (
          <>
            <div className="flex items-center justify-between">
              <Image src="/logo.svg" alt="" width={44} height={44} />
            </div>
            <h2 className="text-2xl font-semibold">Welcome to Manifold!</h2>
            <p className="text-ink-700">
              Use play money to {TRADE_TERM} on politics, tech, sports, and more
              for a chance to win real cash prizes.
            </p>
          </>
        )}
        <div>
          <label htmlFor="display-name" className="mb-1 block font-semibold">
            What should we call you?
          </label>
          <Input
            id="display-name"
            value={name}
            maxLength={30}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => {
              if (!replay) void saveName().catch(console.error)
            }}
            className="w-full"
            placeholder="Enter your name"
            data-cy="onboarding-name-input"
          />
          {nameError && (
            <p className="text-scarlet-600 mt-1 text-sm" role="alert">
              {nameError}
            </p>
          )}
        </div>
        {WELCOME_V3_ENABLED && (user?.referredByUserId || referralSent) && (
          <p className="text-ink-600 text-sm">
            Referred by{' '}
            {savedReferrer?.name ??
              (referralSent
                ? '@' + normalizeReferrerInput(referrer)
                : 'a member')}
          </p>
        )}
        {(!user || canSetReferrer(user)) &&
          !referralSent &&
          (expanded ? (
            <div>
              <label htmlFor="invited-by" className="mb-1 block font-semibold">
                {WELCOME_V3_ENABLED ? 'Referrer username' : 'Invited by'}
              </label>
              <div className="relative">
                <span
                  aria-hidden
                  className="text-ink-500 pointer-events-none absolute inset-y-0 left-3 z-10 flex items-center"
                >
                  @
                </span>
                <Input
                  id="invited-by"
                  className="w-full pl-8"
                  value={referrer}
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="username"
                  disabled={busy}
                  error={!!referralError}
                  aria-invalid={!!referralError}
                  aria-describedby={
                    referralError ? 'invited-by-error' : undefined
                  }
                  onChange={(event) => {
                    setReferrer(event.target.value)
                    setTouched(true)
                    setReferralError('')
                  }}
                />
              </div>
              {WELCOME_V3_ENABLED && (
                <button
                  type="button"
                  className="text-ink-600 py-2 text-sm hover:underline"
                  disabled={busy}
                  onClick={() => {
                    setReferrer('')
                    setTouched(true)
                    setReferralError('')
                    setExpanded(false)
                  }}
                >
                  Nobody
                </button>
              )}
              {referralError && (
                <p
                  id="invited-by-error"
                  role="alert"
                  className="text-scarlet-600 mt-1 text-sm"
                >
                  {referralError}
                </p>
              )}
            </div>
          ) : WELCOME_V3_ENABLED ? (
            <p className="text-ink-600 break-words text-sm">
              {(referrer || touched) && (
                <>
                  Referred by{' '}
                  {referrer ? '@' + normalizeReferrerInput(referrer) : 'Nobody'}{' '}
                  ·{' '}
                </>
              )}
              <button
                type="button"
                className="text-primary-600 py-1 hover:underline"
                disabled={busy}
                onClick={() => setExpanded(true)}
              >
                {referrer || touched ? 'change' : 'Add a referrer'}
              </button>
            </p>
          ) : (
            <button
              type="button"
              className="text-primary-600 text-sm hover:underline"
              onClick={() => setExpanded(true)}
              disabled={busy}
            >
              Invited by a friend?
            </button>
          ))}
      </div>
      <div className="flex shrink-0 flex-row-reverse items-center justify-between gap-2">
        <Button
          type="submit"
          loading={busy}
          className={
            WELCOME_V3_ENABLED
              ? 'min-h-[44px] w-full !rounded-xl font-semibold'
              : undefined
          }
        >
          {nextLabel}
        </Button>
      </div>
      {reviewing && <WelcomeReview variant={version} />}
    </form>
  )
}
