import { ArrowRightIcon } from '@heroicons/react/solid'

import { Banner, useBanner } from 'web/components/nav/banner'
import {
  useWrappedPromotion,
  WRAPPED_PROMOTION_YEAR,
} from 'web/hooks/use-wrapped-promotion'
import { Crane } from './crane'

export function WrappedBanner({ userId }: { userId: string }) {
  const active = useWrappedPromotion()
  const [visible, dismiss] = useBanner(
    `wrapped-${WRAPPED_PROMOTION_YEAR}-${userId}`
  )
  if (!active || !visible) return null

  return (
    <Banner
      link="/wrapped"
      target="_self"
      setShowBanner={dismiss}
      dismissIconClassName="text-white/80 hover:text-white"
      className="items-center bg-gradient-to-r from-[#15102e] via-[#332068] to-[#522ca4] py-2 sm:rounded-lg [&>a]:flex-1"
    >
      <div className="flex items-center gap-3 text-white">
        <svg viewBox="0 0 24 24" className="h-12 w-12 shrink-0" aria-hidden>
          <defs>
            <linearGradient id="wrappedSun" x2="0" y2="1">
              <stop stopColor="#ffcd70" />
              <stop offset="1" stopColor="#f93b94" />
            </linearGradient>
          </defs>
          <circle cx="12" cy="10" r="8" fill="url(#wrappedSun)" />
          <Crane id="bannerWing" />
        </svg>
        <div>
          <div className="text-sm font-bold sm:text-base">
            Your {WRAPPED_PROMOTION_YEAR} Wrapped is here
          </div>
          <div className="flex items-center gap-1 text-xs text-violet-100 sm:text-sm">
            See your year in predictions
            <ArrowRightIcon
              className="h-4 w-4 shrink-0 text-lime-300"
              aria-hidden
            />
          </div>
        </div>
      </div>
    </Banner>
  )
}
