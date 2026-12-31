import {
  CloseButton,
  Dialog,
  DialogBackdrop,
  DialogPanel,
  Transition,
  TransitionChild,
} from '@headlessui/react'
import {
  BriefcaseIcon,
  ChatAlt2Icon,
  QuestionMarkCircleIcon,
  SearchIcon,
  UserCircleIcon,
} from '@heroicons/react/outline'
import {
  BriefcaseIcon as BriefcaseIconSolid,
  ChatAlt2Icon as ChatAlt2IconSolid,
  MenuAlt3Icon,
  QuestionMarkCircleIcon as QuestionMarkCircleIconSolid,
  // SearchIcon as SearchIconSolid,
  UserCircleIcon as UserCircleIconSolid,
  XIcon,
} from '@heroicons/react/solid'
import clsx from 'clsx'
import type { NavProfile } from './profile-summary'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Fragment, useState } from 'react'
import { FaSearch as SearchIconSolid } from 'react-icons/fa'
import { NotificationsIcon } from 'web/components/notifications-icon'
import {
  TrophyCountBubble,
  trophyCountLabel,
} from 'web/components/trophies/trophy-count-bubble'
import { useNavTrophyCount } from 'web/components/trophies/trophy-nudge-provider'
import { useIsIframe } from 'web/hooks/use-is-iframe'
import { useJobsNewBadge } from 'web/hooks/use-jobs-new-badge'
import {
  mergeEntitlements,
  useOptimisticEntitlements,
} from 'web/hooks/use-optimistic-entitlements'
import { useUser } from 'web/hooks/use-user'
import { firebaseLogin } from 'web/lib/firebase/users'
import { trackCallback } from 'web/lib/service/analytics'
import { Col } from '../layout/col'
import { Row } from '../layout/row'
import { Avatar } from '../widgets/avatar'
import { TokenNumber } from '../widgets/token-number'
import Sidebar, { NavigationPreview } from './sidebar'
import { NavItem } from './sidebar-item'

export const BOTTOM_NAV_BAR_HEIGHT = 58

const itemClass =
  'sm:hover:bg-ink-200 block w-full py-1 px-3 text-center sm:hover:text-primary-700 transition-colors'
const selectedItemClass = 'text-primary-700'
const touchItemClass = 'touch-press-effect'
const iconClassName = 'mx-auto my-1 h-[1.6rem] w-[1.6rem]'
const yapIconClassName = ' h-[1.8rem] w-[1.8rem] !mb-[0.19rem] !mt-[0.135rem]'

// Wrapper components for NotificationsIcon to work with the navigation system
const NotificationsIconOutline = (props: { className?: string }) => (
  <NotificationsIcon {...props} solid={false} />
)
const NotificationsIconSolid = (props: { className?: string }) => (
  <NotificationsIcon {...props} solid={true} />
)

function getNavigation(user: NavProfile) {
  return [
    {
      name: 'Browse',
      href: '/home',
      icon: SearchIcon,
      solidIcon: SearchIconSolid,
    },
    {
      name: 'Yap',
      href: '/yap',
      icon: ChatAlt2Icon,
      solidIcon: ChatAlt2IconSolid,
      iconClassName: yapIconClassName,
    },
    {
      name: 'Profile',
      href: `/${user.username}`,
    },
    {
      name: 'Inbox',
      href: `/notifications`,
      icon: NotificationsIconOutline,
      solidIcon: NotificationsIconSolid,
    },
  ]
}

// Signed out there's no "More" drawer, so Jobs gets its own tab.
const signedOutNavigation: NavItem[] = [
  {
    name: 'Browse',
    href: '/browse',
    icon: SearchIcon,
    solidIcon: SearchIconSolid,
    alwaysShowName: true,
  },
  {
    name: 'Jobs',
    href: '/jobs',
    icon: BriefcaseIcon,
    solidIcon: BriefcaseIconSolid,
    // For the NEW dot.
    itemClassName: 'relative',
  },
  {
    name: 'About',
    href: '/about',
    icon: QuestionMarkCircleIcon,
    solidIcon: QuestionMarkCircleIconSolid,
  },
  {
    name: 'Sign in',
    onClick: firebaseLogin,
    icon: UserCircleIcon,
    solidIcon: UserCircleIconSolid,
  },
]

// From https://codepen.io/chris__sev/pen/QWGvYbL
export function BottomNavBar({ preview }: { preview?: NavigationPreview }) {
  const [sidebarOpen, setSidebarOpen] = useState(false)

  const path = usePathname()
  const currentPage = preview?.currentPage ?? path ?? ''
  const viewer = useUser()
  const user = preview ? preview.profile : viewer
  const trophyCount = useNavTrophyCount()

  // Jobs is in the "More" drawer when signed in, and a tab when signed out;
  // flag it there while it's new.
  const showJobsNewBadge = useJobsNewBadge(currentPage)

  const isIframe = useIsIframe()
  if (isIframe && !preview) {
    return null
  }

  const items = user ? getNavigation(user) : signedOutNavigation
  const navigationOptions = preview ? items.map(preview.item) : items

  return (
    <nav
      aria-label="Bottom navigation"
      className="border-ink-100/30 dark:border-ink-300 text-ink-700 bg-canvas-0 fixed inset-x-0 bottom-0 z-50 flex select-none items-center justify-between border-t text-xs lg:hidden"
    >
      {/* role="list" is kept: Safari drops list semantics from list-none lists. */}
      {/* eslint-disable-next-line jsx-a11y/no-redundant-roles */}
      <ul
        role="list"
        className="m-0 flex w-full list-none items-center justify-between p-0"
      >
        {navigationOptions.map((item) => (
          <li key={item.name} className="flex-1">
            <NavBarItem
              item={item}
              currentPage={currentPage}
              user={user}
              trophyCount={item.name === 'Profile' ? trophyCount : 0}
              className={item.name === 'Politics' ? '-mt-1' : ''}
            >
              {item.href === '/jobs' && showJobsNewBadge && (
                <>
                  <JobsNewDot />
                  <span className="sr-only">New: </span>
                </>
              )}
            </NavBarItem>
          </li>
        ))}
        {!!user && (
          <li className="flex-1">
            <button
              type="button"
              aria-label={
                showJobsNewBadge ? 'More menu, new jobs' : 'More menu'
              }
              aria-expanded={sidebarOpen}
              className={clsx(
                itemClass,
                'relative',
                sidebarOpen ? selectedItemClass : ''
              )}
              onClick={() => setSidebarOpen(true)}
            >
              <MenuAlt3Icon className={iconClassName} aria-hidden="true" />
              More
              {showJobsNewBadge && <JobsNewDot />}
            </button>
          </li>
        )}
      </ul>
      {!!user && (
        <>
          <MobileSidebar
            preview={preview}
            sidebarOpen={sidebarOpen}
            setSidebarOpen={setSidebarOpen}
          />
        </>
      )}
    </nav>
  )
}

// The parent needs `relative`.
function JobsNewDot() {
  return (
    <span
      className="absolute right-1/4 top-1 h-2 w-2 rounded-full bg-amber-700 dark:bg-amber-400"
      aria-hidden="true"
    />
  )
}

function NavBarItem(props: {
  item: NavItem
  currentPage: string
  trophyCount: number
  children?: React.ReactNode
  user?: NavProfile | null
  className?: string
}) {
  const { item, currentPage, children, user, className, trophyCount } = props
  const track = trackCallback(
    `navbar: ${item.trackingEventName ?? item.name}`,
    item.name === 'Profile' ? { trophyCount } : undefined
  )
  const [touched, setTouched] = useState(false)
  const optimisticContext = useOptimisticEntitlements()

  if (item.name === 'Profile' && user) {
    const isOnUserProfile = currentPage === `/${user.username}`

    // Merge server entitlements with optimistic updates from shop
    const effectiveEntitlements = mergeEntitlements(
      user.entitlements,
      optimisticContext?.optimisticEntitlements ?? []
    )

    return (
      <Link
        prefetch={item?.prefetch ?? true}
        href={trophyCount ? `/${user.username}?tab=trophies` : item.href ?? '#'}
        aria-current={isOnUserProfile ? 'page' : undefined}
        aria-label={
          trophyCount ? `Profile, ${trophyCountLabel(trophyCount)}` : item.name
        }
        className={clsx(
          itemClass,
          touched && touchItemClass,
          isOnUserProfile && selectedItemClass,
          className
        )}
        onClick={track}
        onTouchStart={() => setTouched(true)}
        onTouchEnd={() => setTouched(false)}
      >
        <Col className="relative mx-auto h-full w-full items-center">
          <div
            className={clsx(
              'relative rounded-full',
              isOnUserProfile && 'ring-2 ring-violet-600'
            )}
          >
            <Avatar
              size="sm"
              avatarUrl={user.avatarUrl}
              noLink
              entitlements={effectiveEntitlements}
              displayContext="profile_sidebar"
            />
            <TrophyCountBubble count={trophyCount} onAvatar />
          </div>
          <Row className="mt-0.5 gap-1">
            <TokenNumber
              amount={user?.balance}
              className="text-violet-600 dark:text-violet-400"
              numberType="short"
              isInline
              coinClassName="!top-[0.1rem]"
            />
          </Row>
        </Col>
      </Link>
    )
  }

  if (!item.href) {
    return (
      <button
        type="button"
        className={clsx(
          itemClass,
          touched && touchItemClass,
          className,
          item.itemClassName
        )}
        onClick={() => {
          track()
          item.onClick?.()
        }}
        onTouchStart={() => setTouched(true)}
        onTouchEnd={() => setTouched(false)}
      >
        {item.icon && (
          <item.icon className={clsx(iconClassName, item.iconClassName)} />
        )}
        {children}
        <NavItemLabel name={item.name} subLabel={item.subLabel} />
      </button>
    )
  }

  const currentBasePath = currentPage?.split('/')[1] ?? ''
  const itemPath = item.href.split('/')[1]
  const isCurrentPage = currentBasePath === itemPath

  // Use solid icon if available and page is active
  const IconComponent =
    isCurrentPage && item.solidIcon ? item.solidIcon : item.icon

  return (
    <Link
      href={item.href}
      aria-current={isCurrentPage ? 'page' : undefined}
      className={clsx(
        itemClass,
        touched && touchItemClass,
        isCurrentPage && selectedItemClass,
        className,
        item.itemClassName
      )}
      onClick={track}
      onTouchStart={() => setTouched(true)}
      onTouchEnd={() => setTouched(false)}
    >
      {IconComponent && (
        <IconComponent className={clsx(iconClassName, item.iconClassName)} />
      )}
      {children}
      <NavItemLabel name={item.name} subLabel={item.subLabel} />
    </Link>
  )
}

function NavItemLabel(props: { name: string; subLabel?: string }) {
  const { name, subLabel } = props
  return (
    <span className="whitespace-nowrap">
      {name}
      {subLabel && (
        <span className="hidden min-[360px]:inline">&nbsp;{subLabel}</span>
      )}
    </span>
  )
}

// Sidebar that slides out on mobile
export function MobileSidebar(props: {
  preview?: NavigationPreview
  sidebarOpen: boolean
  setSidebarOpen: (open: boolean) => void
}) {
  const { sidebarOpen, setSidebarOpen } = props
  return (
    <div>
      <Transition show={sidebarOpen} as={Fragment}>
        <Dialog
          as="div"
          className="fixed inset-0 z-50 flex justify-end"
          onClose={setSidebarOpen}
        >
          <TransitionChild
            as={Fragment}
            enter="transition-opacity ease-linear duration-300"
            enterFrom="opacity-0"
            enterTo="opacity-100"
            leave="transition-opacity ease-linear duration-300"
            leaveFrom="opacity-100"
            leaveTo="opacity-0"
          >
            {/* background cover */}
            <DialogBackdrop className="bg-canvas-100/75 fixed inset-0" />
          </TransitionChild>
          <TransitionChild
            as={Fragment}
            enter="transition ease-in-out duration-300 transform"
            enterFrom="translate-x-full"
            enterTo="translate-x-0"
            leave="transition ease-in-out duration-300 transform"
            leaveFrom="translate-x-0"
            leaveTo="translate-x-full"
          >
            <DialogPanel className="bg-canvas-0 relative w-full max-w-xs">
              <Sidebar
                className="mx-2 overflow-y-auto"
                isMobile
                preview={props.preview}
              />
              <CloseButton className="hover:text-primary-600 focus:text-primary-600 text-ink-500 absolute left-0 top-0 z-50 -translate-x-full outline-none">
                <XIcon className="m-2 h-8 w-8" />
              </CloseButton>
            </DialogPanel>
          </TransitionChild>
        </Dialog>
      </Transition>
    </div>
  )
}
