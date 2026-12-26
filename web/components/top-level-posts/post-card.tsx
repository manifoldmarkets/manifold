import { ChatIcon, ClockIcon } from '@heroicons/react/outline'
import { DotsHorizontalIcon, EyeOffIcon } from '@heroicons/react/solid'
import { fromNow } from 'client-common/lib/time'
import clsx from 'clsx'
import { TopLevelPost } from 'common/top-level-post'
import { buildArray } from 'common/util/array'
import { formatMoney } from 'common/util/format'
import { richTextToString } from 'common/util/parse'
import Link from 'next/link'
import { ReactNode, useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { IoWarning } from 'react-icons/io5'
import { useAdminOrMod } from 'web/hooks/use-admin'
import { useIsHydrated } from 'web/hooks/use-is-hydrated'
import { useUser } from 'web/hooks/use-user'
import { useDisplayUserById } from 'web/hooks/use-user-supabase'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import { getNumPostComments } from 'web/lib/supabase/comments'
import { superBanUser } from 'web/lib/supabase/super-ban-user'
import { ReactButton } from '../contract/react-button'
import { Button } from '../buttons/button'
import { Col } from '../layout/col'
import { Modal } from '../layout/modal'
import { Row } from '../layout/row'
import { Avatar } from '../widgets/avatar'
import { DateTimeTooltip } from '../widgets/datetime-tooltip'
import DropdownMenu from '../widgets/dropdown-menu'
import { MOD_ACTION_TEXT_CLASS } from '../moderation/mod-action'
import { UserLink } from '../widgets/user-link'

export function PostCard(props: { post: TopLevelPost; className?: string }) {
  const { post, className } = props
  const isAdminOrMod = useAdminOrMod()
  const currentUser = useUser()
  const creator = useDisplayUserById(post.creatorId)
  const [commentCount, setCommentCount] = useState<number | null>(null)
  const [visibility, setVisibility] = useState(post.visibility)
  const [confirmingSuperban, setConfirmingSuperban] = useState(false)

  useEffect(() => {
    getNumPostComments(post.id).then(setCommentCount)
  }, [post.id])

  const handleToggleUnlisted = async () => {
    const newVisibility = visibility === 'unlisted' ? 'public' : 'unlisted'
    try {
      await api('update-post', { id: post.id, visibility: newVisibility })
      setVisibility(newVisibility)
      toast.success(`Post marked as ${newVisibility}`)
    } catch (error) {
      console.error('Error updating post visibility:', error)
      const errorMessage = (error as any)?.message || 'Failed to update post'
      toast.error(errorMessage)
    }
  }

  const handleSuperban = () => {
    setConfirmingSuperban(false)
    toast.promise(
      superBanUser(post.creatorId),
      {
        loading: 'Superbanning user...',
        success: (message) => message,
        error: (error) => error.message,
      },
      { success: { duration: 10000 }, error: { duration: 10000 } }
    )
  }

  const dropdownItems = buildArray(
    isAdminOrMod && {
      name: visibility === 'unlisted' ? 'List' : 'Unlist',
      icon: <EyeOffIcon className="h-5 w-5" />,
      onClick: handleToggleUnlisted,
      modAction: true,
    },
    isAdminOrMod && {
      name: 'Superban',
      icon: <IoWarning className="h-5 w-5" />,
      onClick: () => setConfirmingSuperban(true),
      closeOnClick: true,
      modAction: true,
      destructive: true,
    }
  )

  const contentPreview = richTextToString(post.content)
  const isLongContent = contentPreview.length > 200

  return (
    <article
      className={clsx(
        'group relative',
        'bg-canvas-0 rounded-xl',
        'border-ink-200 dark:border-ink-300 border',
        'transition-all duration-200 ease-out',
        'hover:border-primary-300 dark:hover:border-primary-500',
        'hover:shadow-primary-500/5 hover:shadow-lg',
        className
      )}
    >
      <div className="p-5">
        {/* Header */}
        <Row className="items-start justify-between gap-3">
          <Row className="min-w-0 flex-1 items-center gap-3">
            <Avatar
              username={creator?.username ?? post.creatorUsername}
              avatarUrl={creator?.avatarUrl ?? post.creatorAvatarUrl}
              size="sm"
              entitlements={creator?.entitlements}
              displayContext="posts"
            />
            <Col className="min-w-0 flex-1 gap-0.5">
              <UserLink
                className="text-ink-900 text-sm font-medium hover:underline"
                user={{
                  id: post.creatorId,
                  name: creator?.name ?? post.creatorName,
                  username: creator?.username ?? post.creatorUsername,
                  entitlements: creator?.entitlements,
                }}
              />
              <Row className="text-ink-500 items-center gap-1.5 text-xs">
                <ClockIcon className="h-3.5 w-3.5" />
                <DateTimeTooltip time={post.createdTime}>
                  <ViewerTime>
                    {new Date(post.createdTime).toLocaleDateString('en-US', {
                      month: 'short',
                      day: 'numeric',
                    })}
                  </ViewerTime>
                </DateTimeTooltip>
                {post.lastCommentTime && (
                  <>
                    <span>·</span>
                    <DateTimeTooltip time={post.lastCommentTime}>
                      <ViewerTime>
                        Active {fromNow(post.lastCommentTime)}
                      </ViewerTime>
                    </DateTimeTooltip>
                  </>
                )}
              </Row>
            </Col>
          </Row>

          {/* Admin dropdown */}
          {isAdminOrMod && dropdownItems.length > 0 && (
            <div className="relative z-10">
              <DropdownMenu
                ariaLabel="Post options"
                items={dropdownItems}
                buttonContent={
                  <DotsHorizontalIcon
                    className={clsx(
                      'h-5 w-5 transition-colors',
                      MOD_ACTION_TEXT_CLASS
                    )}
                  />
                }
                menuWidth="w-40"
                buttonClass="p-1 hover:bg-ink-100 rounded-lg transition-colors"
              />
            </div>
          )}
        </Row>

        {/* Title */}
        <div className="mt-4">
          <Row className="items-start gap-2">
            {visibility === 'unlisted' && (
              <EyeOffIcon className="text-ink-400 mt-0.5 h-4 w-4 flex-shrink-0" />
            )}
            <h3 className="text-ink-900 group-hover:text-primary-600 text-lg font-semibold leading-snug tracking-tight transition-colors">
              {post.title}
            </h3>
          </Row>
        </div>

        {/* Content preview */}
        <p
          className={clsx(
            'text-ink-600 mt-2 text-sm leading-relaxed',
            isLongContent ? 'line-clamp-3' : 'line-clamp-5'
          )}
        >
          {contentPreview}
        </p>

        {/* Footer */}
        <Row className="border-ink-100 dark:border-ink-200 mt-4 items-center justify-between border-t pt-4">
          <Row className="items-center gap-4">
            {/* Comment count */}
            {commentCount !== null && (
              <Row className="text-ink-500 items-center gap-1.5 text-sm">
                <ChatIcon className="h-6 w-6" />
                <span className="tabular-nums">{commentCount}</span>
              </Row>
            )}
          </Row>

          <Row className="items-center gap-3">
            {(post.tippedAmount ?? 0) > 0 && (
              <span className="text-sm font-medium text-teal-500">
                {(post.tippedAmount ?? 0) > 0 ? '+' : ''}
                {formatMoney(post.tippedAmount ?? 0)} tips
              </span>
            )}

            {/* Like button */}
            <div
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
              }}
              className="relative z-10"
            >
              <ReactButton
                contentId={post.id}
                contentCreatorId={post.creatorId}
                user={currentUser}
                contentType={'post'}
                contentText={post.title}
                trackingLocation={'post card'}
                reactionType={'like'}
                size={'xs'}
                color="gray-white"
                className="group"
                heartClassName="stroke-ink-700 dark:stroke-ink-400 group-hover:stroke-ink-900 dark:group-hover:stroke-ink-300"
                userReactedWith={
                  currentUser && post.likedByUserIds?.includes(currentUser.id)
                    ? 'like'
                    : 'none'
                }
              />
            </div>
          </Row>
        </Row>
      </div>

      {/* Full card link overlay */}
      <Link
        aria-label={post.title}
        href={`/post/${post.slug}`}
        onClick={() => {
          track('select post card', {
            slug: post.slug,
            postId: post.id,
          })
        }}
        className="absolute inset-0 rounded-xl"
      />

      <Modal
        open={confirmingSuperban}
        setOpen={setConfirmingSuperban}
        size="md"
        ariaLabel="Superban"
      >
        <Col className="bg-canvas-0 text-ink-1000 gap-4 rounded-md p-4">
          <p>
            Are you sure you want to superban {post.creatorName}? This will ban
            them, unlist and N/A all their markets, and hide all their comments.
          </p>
          <Row className="justify-around">
            <Button color="red" onClick={handleSuperban}>
              Yes, superban
            </Button>
            <Button color="gray" onClick={() => setConfirmingSuperban(false)}>
              No, cancel
            </Button>
          </Row>
        </Col>
      </Modal>
    </article>
  )
}

// The server formats times in UTC, and the page is cached. Hydrate with its
// text, so that nothing flickers when it is already right for the viewer. The
// new key then makes a new element: React would leave the server's text as is.
function ViewerTime(props: { children: ReactNode }) {
  const isHydrated = useIsHydrated()
  return (
    <span key={String(isHydrated)} suppressHydrationWarning>
      {props.children}
    </span>
  )
}

export function PostCardList(props: {
  posts: TopLevelPost[]
  highlightCards?: string[]
  limit?: number
}) {
  const { posts, limit } = props

  const [shownPosts, setShownPosts] = useState<TopLevelPost[]>(posts)
  useEffect(() => {
    if (limit && limit != 0) {
      setShownPosts(posts.slice(0, limit))
    } else {
      setShownPosts(posts)
    }
  }, [posts, limit])

  return (
    <div className="w-full space-y-3">
      {shownPosts.map((post) => (
        <PostCard key={post.id} post={post} />
      ))}
      {limit && limit != 0 && posts.length > limit && (
        <div className="flex justify-center pt-2">
          <button
            className="text-primary-600 hover:text-primary-700 text-sm font-medium transition-colors"
            onClick={() => setShownPosts(posts)}
          >
            Show all {posts.length} posts
          </button>
        </div>
      )}
    </div>
  )
}
