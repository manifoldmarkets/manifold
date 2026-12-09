import { BookmarkIcon } from '@heroicons/react/outline'
import {
  BookmarkIcon as FilledBookmarkIcon,
  ChevronDownIcon,
} from '@heroicons/react/solid'
import clsx from 'clsx'
import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { BiSolidVolumeMute } from 'react-icons/bi'
import { Group } from 'common/group'
import { TOPIC_IDS_YOU_CANT_FOLLOW } from 'common/supabase/groups'
import { buildArray } from 'common/util/array'
import { removeEmojis } from 'common/util/string'
import { blockGroup, unBlockGroup } from 'web/components/topics/topic-dropdown'
import {
  internalFollowTopic,
  internalUnfollowTopic,
} from 'web/components/topics/topics-button'
import DropdownMenu, {
  DropdownItem,
} from 'web/components/widgets/dropdown-menu'
import { useIsFollowingTopic } from 'web/hooks/use-group-supabase'
import { usePrivateUser, useUser } from 'web/hooks/use-user'
import { firebaseLogin } from 'web/lib/firebase/users'

/**
 * Follow or block the topic behind a sports page. The button says which you
 * do now (Follow, Following, Blocked); its menu does either, and says what
 * each does. Blocking unfollows. Signed-out visitors get the sign-in prompt.
 * Icon-only on phones, where the heading needs the room. In a sports page's
 * toolbar it's icon-only everywhere, styled like the tools beside it.
 */
export function SportTopicMenu(props: {
  topic: Group
  variant?: 'button' | 'toolbar'
}) {
  const { topic } = props
  const toolbar = props.variant === 'toolbar'
  const user = useUser()
  const privateUser = usePrivateUser()
  const { isFollowing, setIsFollowing, loadFailed, reload } =
    useIsFollowingTopic(topic.slug)
  // Always the account's own state, which the block endpoint's write
  // broadcasts back. After a block or unblock here the button waits, dimmed,
  // until the account shows it, for a few seconds at most.
  const blocked = !!privateUser?.blockedGroupSlugs?.includes(topic.slug)
  const [awaiting, setAwaiting] = useState<boolean>()
  useEffect(() => {
    if (awaiting === undefined) return
    if (blocked === awaiting) {
      setAwaiting(undefined)
      return
    }
    const timer = setTimeout(() => setAwaiting(undefined), 4000)
    return () => clearTimeout(timer)
  }, [awaiting, blocked])
  const [running, setRunning] = useState(false)
  const busy = running || awaiting !== undefined
  const name = removeEmojis(topic.name).trim() || topic.name
  const canFollow = !TOPIC_IDS_YOU_CANT_FOLLOW.includes(topic.id)

  const run = async (action: () => Promise<void>) => {
    setRunning(true)
    try {
      await action()
    } finally {
      setRunning(false)
    }
  }
  // The follow helpers toast their own failures and resolve whether it went
  // through: a failure leaves the button as it was. If the follow state never
  // loaded, it's asked for first (following a topic twice is an error):
  // already following, nothing to do; still unknown, say so and stop.
  const follow = () =>
    run(async () => {
      if (isFollowing === undefined && user) {
        const following = await reload()
        if (following === undefined) {
          toast.error(`Couldn't check whether you follow ${name}. Try again.`)
          return
        }
        if (following) return
      }
      if (await internalFollowTopic(user, topic)) setIsFollowing(true)
    })
  const unfollow = () =>
    run(async () => {
      if (await internalUnfollowTopic(user, topic)) setIsFollowing(false)
    })
  const setBlock = (block: boolean) =>
    run(async () => {
      if (!user) {
        await firebaseLogin()
        return
      }
      try {
        await (block ? blockGroup(topic.slug) : unBlockGroup(topic.slug))
      } catch {
        toast.error(`Couldn't ${block ? 'block' : 'unblock'} ${name}`)
        return
      }
      setAwaiting(block)
      if (block) {
        setIsFollowing(false)
        toast(`Blocked ${name}. Its markets won't show in your feeds.`)
      } else {
        toast(`Unblocked ${name}.`)
      }
    })

  const state = blocked ? 'Blocked' : isFollowing ? 'Following' : 'Follow'
  const Icon = blocked
    ? BiSolidVolumeMute
    : isFollowing
    ? FilledBookmarkIcon
    : BookmarkIcon
  const items = buildArray<DropdownItem>(
    canFollow &&
      !blocked && {
        name: isFollowing ? 'Unfollow' : 'Follow',
        icon: isFollowing ? (
          <BookmarkIcon className="h-5 w-5" />
        ) : (
          <FilledBookmarkIcon className="h-5 w-5" />
        ),
        buttonContent: (
          <ItemText
            title={`${isFollowing ? 'Unfollow' : 'Follow'} ${name}`}
            detail={
              isFollowing ? undefined : 'See its markets in your home feed.'
            }
          />
        ),
        onClick: isFollowing ? unfollow : follow,
      },
    {
      name: blocked ? 'Unblock' : 'Block',
      icon: <BiSolidVolumeMute className="h-5 w-5" />,
      buttonContent: (
        <ItemText
          title={`${blocked ? 'Unblock' : 'Block'} ${name}`}
          detail={
            blocked
              ? 'Its markets show in your feeds again.'
              : 'Hides its markets from your feeds.'
          }
        />
      ),
      onClick: () => setBlock(!blocked),
    }
  )

  return (
    <DropdownMenu
      items={items}
      closeOnClick
      // Waits for the follow state, unless it failed to load: Block still
      // works then, and Follow checks the state again first.
      buttonDisabled={
        busy || (!!user && isFollowing === undefined && !loadFailed)
      }
      menuWidth="w-72"
      anchor={{ to: 'bottom end', gap: 8, padding: 8 }}
      buttonContent={(open) => (
        <span
          title={toolbar ? `${state}: follow or block ${name}` : undefined}
          className={clsx(
            'flex shrink-0 items-center justify-center transition-colors',
            toolbar
              ? 'h-9 gap-0.5 rounded-lg pl-2 pr-1'
              : 'min-h-[40px] min-w-[40px] gap-1 rounded-md border px-2.5 text-sm font-medium sm:px-3',
            busy && 'opacity-60',
            toolbar
              ? blocked
                ? 'bg-ink-100 text-ink-700 hover:bg-ink-200'
                : isFollowing
                ? 'bg-primary-50 text-primary-700 hover:bg-primary-100'
                : 'text-ink-600 hover:bg-canvas-100'
              : blocked
              ? 'border-ink-300 bg-ink-100 text-ink-700 hover:bg-ink-200'
              : isFollowing
              ? 'border-primary-300 bg-primary-50 text-primary-700 hover:bg-primary-100'
              : 'border-ink-200 bg-canvas-0 text-ink-700 hover:bg-canvas-50'
          )}
        >
          <Icon className="h-4 w-4" aria-hidden />
          {!toolbar && <span className="hidden sm:inline">{state}</span>}
          <span className="sr-only">{`${state}: follow or block ${name}`}</span>
          <ChevronDownIcon
            className={clsx(
              'transition-transform',
              toolbar ? 'h-3.5 w-3.5' : 'h-4 w-4',
              open && 'rotate-180'
            )}
            aria-hidden
          />
        </span>
      )}
    />
  )
}

function ItemText(props: { title: string; detail?: string }) {
  const { title, detail } = props
  return (
    <span className="flex min-w-0 flex-col">
      <span className="text-ink-900 truncate font-medium">{title}</span>
      {detail && <span className="text-ink-500 text-xs">{detail}</span>}
    </span>
  )
}

/**
 * Under a blocked topic's heading, where its own page still shows it: what
 * blocking it does everywhere else.
 */
export function BlockedTopicNotice() {
  return (
    <span className="inline-flex items-center gap-1">
      <BiSolidVolumeMute className="h-4 w-4 shrink-0" aria-hidden />
      Blocked: its markets are hidden from your feeds.
    </span>
  )
}

/** Whether the visitor blocked this topic. */
export function useIsTopicBlocked(topic: Group | undefined) {
  const privateUser = usePrivateUser()
  return !!topic && !!privateUser?.blockedGroupSlugs?.includes(topic.slug)
}
