import clsx from 'clsx'
import Link from 'next/link'
import { useEffect, useState } from 'react'

import { APPLE_APP_URL, GOOGLE_PLAY_APP_URL } from 'common/envs/constants'
import { FIND_MARKET, TrophyDefinition } from 'common/trophies'
import { Button, SizeType, buttonClass } from 'web/components/buttons/button'
import { MobileAppsQRCodeDialog } from 'web/components/buttons/mobile-apps-qr-code-button'
import { useNativeInfo } from 'web/components/native-message-provider'
import { useUser } from 'web/hooks/use-user'
import { track } from 'web/lib/service/analytics'
import { isAndroid, isIOS } from 'web/lib/util/device'
import { FollowTopicsModal } from './follow-topics-modal'

// The button that takes you to where a trophy is earned, from its card and
// from Next trophy. Topics opens the picker in place. Push needs the app, so
// a phone browser goes to its app store and a computer gets the QR code.
export function TrophyCtaButton(props: {
  definition: TrophyDefinition
  source: 'next trophy' | 'trophy modal' | 'getting started guides'
  size?: SizeType
  className?: string
  // Opens a topic picker the caller keeps open, when this button can unmount
  // mid-pick (Next trophy turns into Claim on the last follow needed).
  onFollowTopics?: () => void
}) {
  const { definition, source, size = 'sm', className, onFollowTopics } = props
  const user = useUser()
  const { isNative } = useNativeInfo()
  const storeUrl = useAppStoreUrl()
  const [topicsOpen, setTopicsOpen] = useState(false)
  const [qrOpen, setQrOpen] = useState(false)
  // No trades yet means no Trades tab to sell from: find a market first.
  const link =
    definition.statKey === 'starterSells' && !user?.lastBetTime
      ? FIND_MARKET
      : definition.link
  if (!link) return null

  const classes = clsx(buttonClass(size, 'indigo'), className)
  const trackClick = (href: string) =>
    track('trophies find a market clicked', {
      source,
      trophyId: definition.id,
      href,
    })

  if (definition.statKey === 'topicsFollowed' && user) {
    return (
      <>
        <Button
          size={size}
          color="indigo"
          className={className}
          onClick={() => {
            if (onFollowTopics) onFollowTopics()
            else setTopicsOpen(true)
            track('trophies follow topics clicked', {
              source,
              trophyId: definition.id,
            })
          }}
        >
          {link.text}
        </Button>
        {topicsOpen && (
          <FollowTopicsModal
            userId={user.id}
            open={topicsOpen}
            setOpen={setTopicsOpen}
          />
        )}
      </>
    )
  }

  if (definition.statKey === 'pushEnabled' && !isNative) {
    if (storeUrl) {
      return (
        <a
          href={storeUrl}
          className={classes}
          onClick={() => trackClick(storeUrl)}
        >
          Get the app
        </a>
      )
    }
    return (
      <>
        <Button
          size={size}
          color="indigo"
          className={className}
          onClick={() => {
            setQrOpen(true)
            trackClick('qr code')
          }}
        >
          Get the app
        </Button>
        <MobileAppsQRCodeDialog
          isModalOpen={qrOpen}
          setIsModalOpen={setQrOpen}
        />
      </>
    )
  }

  return (
    <Link
      href={link.href}
      className={classes}
      onClick={() => trackClick(link.href)}
    >
      {link.text}
    </Link>
  )
}

// The phone's app store, or undefined on a computer. Read after mount: the
// server doesn't know the device.
function useAppStoreUrl() {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    setUrl(
      isIOS() ? APPLE_APP_URL : isAndroid() ? GOOGLE_PLAY_APP_URL : undefined
    )
  }, [])
  return url
}
