import {
  BriefcaseIcon,
  ChatIcon,
  ChatAlt2Icon,
  DeviceMobileIcon,
  DotsHorizontalIcon,
  GiftIcon,
  HeartIcon,
  LoginIcon,
  LogoutIcon,
  MoonIcon,
  QuestionMarkCircleIcon,
  SearchIcon,
  SparklesIcon,
  StarIcon,
  SunIcon,
} from '@heroicons/react/outline'
// import { PiTelevisionSimple } from 'react-icons/pi'
import clsx from 'clsx'
import { useState } from 'react'
import TrophyIcon from 'web/lib/icons/trophy-icon.svg'

import { buildArray } from 'common/util/array'
import { SHOP_ITEMS } from 'common/shop/items'
import { getTotalPrizePool, SweepstakesPrize } from 'common/sweepstakes'
import { DAY_MS, isAprilFools } from 'common/util/time'
import { AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { usePathname, useRouter } from 'next/navigation'
import { LuGem } from 'react-icons/lu'
import { IoCompassOutline } from 'react-icons/io5'
import { TbBallBasketball } from 'react-icons/tb'
import { AppBadgesOrGetAppButton } from 'web/components/buttons/app-badges-or-get-app-button'
import { CreateQuestionButton } from 'web/components/buttons/create-question-button'
import { NotificationsIcon } from 'web/components/notifications-icon'
import { useAdminOrMod } from 'web/hooks/use-admin'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useJobsNewBadge } from 'web/hooks/use-jobs-new-badge'
import { useWrappedPromotion } from 'web/hooks/use-wrapped-promotion'
import { useTheme } from 'web/hooks/use-theme'
import { useUser } from 'web/hooks/use-user'
import { firebaseLogin, firebaseLogout } from 'web/lib/firebase/users'
import { withTracking } from 'web/lib/service/analytics'
import { MobileAppsQRCodeDialog } from '../buttons/mobile-apps-qr-code-button'
import { SidebarSignUpButton } from '../buttons/sign-up-button'
import { Col } from '../layout/col'
import DropdownMenu from '../widgets/dropdown-menu'
import { AddFundsButton } from '../profile/add-funds-button'
import { ReportsIcon } from '../reports-icon'
import { LiveTVIcon } from '../tv-icon'
import { useTVIsLive } from '../tv/tv-schedule'
import { ManifoldLogo } from './manifold-logo'
import { NavProfile, ProfileSummary } from './profile-summary'
import { NavItem, SidebarItem } from './sidebar-item'

function formatPrizePoolLabel(
  prizes: SweepstakesPrize[] | undefined
): string | undefined {
  if (!prizes) return undefined
  const total = getTotalPrizePool(prizes)
  if (!Number.isFinite(total) || total <= 0) return undefined
  if (total < 1000) return `$${total}`
  const thousands = total / 1000
  return `$${thousands.toLocaleString(undefined, {
    maximumFractionDigits: 1,
  })}k`
}

export const SPEND_MANA_ENABLED = true

// Newest visibleSinceTime across all visible items. The sidebar NEW badge
// fires when this exceeds the current user's lastShopVisitTime.
const NEWEST_SHOP_ITEM_TIME = Math.max(
  0,
  ...SHOP_ITEMS.filter((i) => !i.hidden).map((i) => i.visibleSinceTime ?? 0)
)

const BADGE_COLORS = [
  'bg-red-500 text-white',
  'bg-amber-400 text-amber-900',
  'bg-green-500 text-white',
  'bg-blue-500 text-white',
  'bg-purple-500 text-white',
  'bg-pink-500 text-white',
  'bg-cyan-400 text-cyan-900',
  'bg-orange-500 text-white',
  'bg-indigo-500 text-white',
  'bg-emerald-500 text-white',
  'bg-rose-500 text-white',
  'bg-yellow-300 text-yellow-900',
  'bg-lime-400 text-lime-900',
  'bg-fuchsia-500 text-white',
  'bg-teal-500 text-white',
  'bg-sky-400 text-sky-900',
  'bg-violet-500 text-white',
  'bg-red-400 text-white',
  'bg-amber-500 text-white',
  'bg-green-400 text-white',
]

// Deterministic pseudo-random from seed
function seededRandom(seed: number) {
  const x = Math.sin(seed) * 10000
  return x - Math.floor(x)
}

function AprilFoolsBadgeExplosion() {
  // Distribute badges in an elliptical spread around the button center,
  // evenly spaced by angle with some randomized jitter for personality.
  const cx = 70 // approx center of Shop button
  const cy = 16
  const count = BADGE_COLORS.length
  return (
    <>
      {BADGE_COLORS.map((color, i) => {
        const r = (n: number) => seededRandom(i * 7 + n)
        const angle = (i / count) * Math.PI * 2 + (r(1) - 0.5) * 0.5
        const radiusX = 55 + r(2) * 40
        const radiusY = 22 + r(3) * 16
        const x = cx + Math.cos(angle) * radiusX
        const y = cy + Math.sin(angle) * radiusY
        const rotation = r(4) * 40 - 20
        const scale = 0.65 + r(5) * 0.5
        return (
          <span
            key={i}
            className={clsx(
              'pointer-events-none absolute whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] font-bold',
              color
            )}
            style={{
              left: `${x}px`,
              top: `${y}px`,
              transform: `rotate(${rotation}deg) scale(${scale})`,
              zIndex: i,
            }}
          >
            NEW
          </span>
        )
      })}
    </>
  )
}

// A read-only page can display the same navigation with a sample profile
// without giving descendants an authenticated account.
export type NavigationPreview = {
  profile?: NavProfile
  homeHref: string
  accountAction?: React.ReactNode
  onSignUp: () => void
  currentPage: string
  item: (item: NavItem) => NavItem
}

export default function Sidebar(props: {
  preview?: NavigationPreview
  className?: string
  isMobile?: boolean
}) {
  const { className, isMobile, preview } = props
  const router = useRouter()
  const pathname = usePathname()
  const currentPage = preview?.currentPage ?? pathname ?? undefined
  const user = useUser()
  const profile = preview ? preview.profile : user
  const isAdminOrMod = useAdminOrMod()
  const [isModalOpen, setIsModalOpen] = useState(false)

  const { theme, setTheme } = useTheme()

  const toggleTheme = () => {
    setTheme(theme === 'auto' ? 'dark' : theme === 'dark' ? 'light' : 'auto')
  }

  const isNewUser = !!user && user.createdTime > Date.now() - DAY_MS

  const isLiveTV = useTVIsLive(10)

  // Per-user NEW badge: shows once user data is loaded AND any visible shop
  // item became visible since the user last visited /shop. Default-to-hide
  // while user is loading prevents the badge from flashing in then out.
  const lastShopVisit = user?.lastShopVisitTime ?? user?.createdTime ?? 0
  const showShopNewBadge = !!user && NEWEST_SHOP_ITEM_TIME > lastShopVisit

  // Jobs moves up from "More" with a NEW badge until this browser opens /jobs
  // after the board changes (see use-jobs-new-badge.ts).
  const showJobsNewBadge = useJobsNewBadge(currentPage)
  const showWrapped = useWrappedPromotion()

  const { data: sweepstakesData } = useAPIGetter(
    'get-sweepstakes',
    {},
    undefined,
    undefined,
    !preview
  )
  const prizeCloseTime = sweepstakesData?.sweepstakes?.closeTime
  const prizePoolLabel =
    prizeCloseTime && prizeCloseTime > Date.now()
      ? formatPrizePoolLabel(sweepstakesData?.sweepstakes?.prizes)
      : undefined

  const navOptions = isMobile
    ? getMobileNav(!!profile, {
        isNewUser,
        isLiveTV,
        isAdminOrMod: isAdminOrMod,
        showShopNewBadge,
        showJobsNewBadge,
        prizePoolLabel,
      })
    : getDesktopNav(!!profile, () => setIsModalOpen(true), {
        isNewUser,
        isLiveTV,
        isAdminOrMod: isAdminOrMod,
        showShopNewBadge,
        showJobsNewBadge,
      })

  const bottomItems = bottomNav(
    !!profile,
    theme,
    toggleTheme,
    router,
    isMobile,
    showJobsNewBadge,
    showWrapped
  )

  const bottomNavOptions = preview ? bottomItems.map(preview.item) : bottomItems

  const createMarketButton = profile && !user?.isBannedFromPosting && (
    <CreateQuestionButton
      key="create-market-button"
      className={'mt-4 w-full'}
    />
  )

  const addFundsButton = user && (
    <AddFundsButton
      userId={user.id}
      className="w-full whitespace-nowrap"
      size="xl"
    />
  )

  return (
    <nav
      aria-label="Sidebar"
      className={clsx(
        'flex h-screen flex-col',
        isMobile && 'sidebar-scroll overscroll-contain',
        className
      )}
    >
      <ManifoldLogo className="pb-3 pt-6" href={preview?.homeHref} />

      {profile && !isMobile && (
        <ProfileSummary user={profile} className="mb-3" />
      )}

      <MobileAppsQRCodeDialog
        key="mobile-apps-qr-code"
        isModalOpen={isModalOpen}
        setIsModalOpen={setIsModalOpen}
      />
      <ul
        className={clsx(
          'm-0 mb-4 flex list-none flex-col gap-1 p-0',
          // On a short desktop screen the links scroll, so "More" (theme,
          // sign out) stays on screen. The phone drawer scrolls as a whole.
          // The 4px of padding, taken back by the negative margin, and the
          // matching scroll padding keep a focus outline (2px, 2px out)
          // inside the scroll box.
          !isMobile &&
            'sidebar-scroll -mx-1 -mt-1 min-h-0 scroll-p-1 overflow-y-auto overflow-x-hidden overscroll-contain p-1'
        )}
      >
        {(preview ? navOptions.map(preview.item) : navOptions).map((item) => (
          <li key={item.name}>
            {item.name === 'Shop' && isAprilFools() ? (
              <div className="relative">
                <SidebarItem item={item} currentPage={currentPage} />
                <AprilFoolsBadgeExplosion />
              </div>
            ) : (
              <SidebarItem item={item} currentPage={currentPage} />
            )}
          </li>
        ))}
        {!profile && (
          <li>
            <SidebarSignUpButton onSignUp={preview?.onSignUp} />
          </li>
        )}
        {(createMarketButton || addFundsButton) && (
          <li>
            <Col className="gap-2">
              {createMarketButton}
              {preview?.accountAction ?? addFundsButton}
            </Col>
          </li>
        )}
      </ul>
      <ul
        className={clsx(
          'm-0 mb-6 mt-auto flex list-none flex-col gap-1 p-0',
          isMobile && 'pb-8'
        )}
      >
        {!!profile && (
          <li className="list-none">
            <AppBadgesOrGetAppButton hideOnDesktop className="mb-2" />
          </li>
        )}
        {/* On mobile (drawer) the bottom items are flat. On desktop they live
            behind a "More" popover that floats up and overlaps the buttons
            above it, so the menu can grow without crowding short viewports. */}
        {isMobile ? (
          bottomNavOptions.map((item) => (
            <li key={item.name}>
              <SidebarItem item={item} currentPage={currentPage} />
            </li>
          ))
        ) : (
          <li>
            <DropdownMenu
              className="w-full"
              buttonClass="w-full"
              anchor={{ to: 'top start', gap: 8 }}
              menuWidth="w-56"
              buttonContent={(open) => (
                <div
                  className={clsx(
                    'group flex w-full items-center rounded-md px-3 py-2 text-sm font-medium',
                    open
                      ? 'bg-ink-200 text-ink-900'
                      : 'text-ink-600 hover:bg-primary-100 hover:text-ink-700'
                  )}
                >
                  <DotsHorizontalIcon
                    className="text-ink-500 group-hover:text-ink-600 -ml-1 mr-3 h-6 w-6 flex-shrink-0"
                    aria-hidden="true"
                  />
                  <span className="truncate">More</span>
                </div>
              )}
              items={bottomNavOptions.map((item) => ({
                name: item.name,
                buttonContent: item.children ?? item.name,
                icon: item.icon ? <item.icon className="h-5 w-5" /> : undefined,
                isLink: !!item.href,
                linkProps: item.href
                  ? {
                      href: item.href,
                      target: item.href.startsWith('/') ? undefined : '_blank',
                    }
                  : undefined,
                onClick: item.onClick,
              }))}
            />
          </li>
        )}
      </ul>
    </nav>
  )
}

function NewBadge() {
  return (
    <span className="ml-2 rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
      NEW
    </span>
  )
}

const jobsNavItem = (showNewBadge: boolean): NavItem => ({
  name: 'Jobs',
  href: '/jobs',
  icon: BriefcaseIcon,
  children: showNewBadge ? (
    <>
      Jobs
      <NewBadge />
    </>
  ) : undefined,
})

// The hub pages, beside Browse in every nav. Sports, which the sidebar never
// linked, is where new visitors go on to bet most often. Perps and Elections
// stay out of the sidebar for now; Browse's pill row links both. /stats counts
// clicks on these by their event name ('sidebar: Sports'), so a renamed item
// needs its new name added to sidebarEvents in common/src/stat-surfaces.ts.
const HUB_NAV_ITEMS: NavItem[] = [
  { name: 'Sports', href: '/sports', icon: TbBallBasketball },
]

const getDesktopNav = (
  loggedIn: boolean,
  openDownloadApp: () => void,
  options: {
    isNewUser: boolean
    showShopNewBadge: boolean
    showJobsNewBadge: boolean
    isLiveTV?: boolean
    isAdminOrMod: boolean
  }
) => {
  const { isLiveTV, showJobsNewBadge } = options
  if (loggedIn)
    return buildArray(
      { name: 'Browse', href: '/home', icon: SearchIcon },
      ...HUB_NAV_ITEMS,
      {
        name: 'Yap',
        href: '/yap',
        icon: ChatAlt2Icon,
        iconClassName: '!h-[1.6rem] !w-[1.6rem] !mr-[0.65rem]',
      },
      isLiveTV && {
        name: 'TV',
        href: '/tv',
        icon: LiveTVIcon,
      },
      {
        name: 'Notifications',
        href: `/notifications`,
        icon: NotificationsIcon,
      },
      { name: 'Leagues', href: '/leagues', icon: TrophyIcon },
      // Otherwise under "More" (see bottomNav).
      showJobsNewBadge && jobsNavItem(true),
      // Show shop when enabled OR for admins (testing)
      (SPEND_MANA_ENABLED || options.isAdminOrMod) && {
        name: 'Shop',
        href: '/shop',
        icon: LuGem,
        modAction: !SPEND_MANA_ENABLED,
        children: options.showShopNewBadge ? (
          <>
            Shop
            <NewBadge />
          </>
        ) : undefined,
      },
      options.isAdminOrMod && {
        name: 'Reports',
        href: '/reports',
        icon: ReportsIcon,
        modAction: true,
      }
    )

  return buildArray(
    { name: 'Browse', href: '/', icon: SearchIcon },
    ...HUB_NAV_ITEMS,
    { name: 'Predictle', href: '/predictle', icon: SparklesIcon },
    showJobsNewBadge && jobsNavItem(true),
    { name: 'About', href: '/about', icon: QuestionMarkCircleIcon },
    { name: 'App', onClick: openDownloadApp, icon: DeviceMobileIcon }
  )
}

const getMobileNav = (
  loggedIn: boolean,
  options: {
    isNewUser: boolean
    showShopNewBadge: boolean
    showJobsNewBadge: boolean
    isLiveTV?: boolean
    isAdminOrMod: boolean
    prizePoolLabel?: string
  }
) => {
  const {
    isAdminOrMod,
    isLiveTV,
    showShopNewBadge,
    showJobsNewBadge,
    prizePoolLabel,
  } = options

  return buildArray<NavItem>(
    ...HUB_NAV_ITEMS,
    loggedIn && {
      name: 'Prize Drawing',
      href: '/prize',
      icon: GiftIcon,
      children: prizePoolLabel ? (
        <>
          Prize Drawing
          <span className="ml-2 rounded-full bg-green-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
            {prizePoolLabel}
          </span>
        </>
      ) : undefined,
    },
    { name: 'Leagues', href: '/leagues', icon: TrophyIcon },
    { name: 'Explore', href: '/explore', icon: IoCompassOutline },
    { name: 'Forum', href: '/posts', icon: ChatIcon },
    jobsNavItem(showJobsNewBadge),
    { name: 'Charity', href: '/charity', icon: HeartIcon },
    loggedIn && {
      name: 'Referrals',
      href: '/referrals',
      icon: StarIcon,
    },
    isLiveTV && {
      name: 'TV',
      href: '/tv',
      icon: LiveTVIcon,
    },
    isAdminOrMod && {
      name: 'Reports',
      href: '/reports',
      icon: ReportsIcon,
      modAction: true,
    },
    // Show shop when enabled OR for admins (testing).
    (SPEND_MANA_ENABLED || isAdminOrMod) && {
      name: 'Shop',
      href: '/shop',
      icon: LuGem,
      modAction: !SPEND_MANA_ENABLED,
      children: showShopNewBadge ? (
        <>
          Shop
          <NewBadge />
        </>
      ) : undefined,
    }
  )
}

const bottomNav = (
  loggedIn: boolean,
  theme: 'light' | 'dark' | 'auto',
  toggleTheme: () => void,
  router: AppRouterInstance,
  isMobile: boolean | undefined,
  showJobsNewBadge: boolean,
  showWrapped: boolean
) =>
  buildArray<NavItem>(
    loggedIn &&
      showWrapped && {
        name: 'Wrapped',
        href: '/wrapped',
        icon: SparklesIcon,
        iconClassName: 'text-primary-500',
        prefetch: false,
      },
    loggedIn &&
      !isMobile && {
        name: 'Explore',
        href: '/explore',
        icon: IoCompassOutline,
      },
    loggedIn && !isMobile && { name: 'Forum', href: '/posts', icon: ChatIcon },
    // Jobs only belongs in the bottom section on desktop (behind "More"). On
    // mobile it lives higher up in the main nav list (see getMobileNav). While
    // it has a NEW badge, desktop shows it in the main list instead.
    !isMobile &&
      !showJobsNewBadge && { name: 'Jobs', href: '/jobs', icon: BriefcaseIcon },
    loggedIn &&
      !isMobile && {
        name: 'Referrals',
        href: '/referrals',
        icon: StarIcon,
      },
    loggedIn && { name: 'About', href: '/about', icon: QuestionMarkCircleIcon },
    {
      name: theme ?? 'auto',
      children:
        theme === 'light' ? (
          'Light'
        ) : theme === 'dark' ? (
          'Dark'
        ) : (
          <>
            <span className="hidden dark:inline">Dark</span>
            <span className="inline dark:hidden">Light</span> (auto)
          </>
        ),
      icon: ({ className, ...props }) => (
        <>
          <MoonIcon
            className={clsx(className, 'hidden dark:block')}
            {...props}
          />
          <SunIcon
            className={clsx(className, 'block dark:hidden')}
            {...props}
          />
        </>
      ),
      onClick: toggleTheme,
    },
    loggedIn && {
      name: 'Sign out',
      icon: LogoutIcon,
      onClick: async () => {
        await withTracking(firebaseLogout, 'sign out')()
        await router.refresh()
      },
    },
    !loggedIn && { name: 'Sign in', icon: LoginIcon, onClick: firebaseLogin }
  )
