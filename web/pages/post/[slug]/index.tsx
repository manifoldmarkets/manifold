import {
  DotsHorizontalIcon,
  EyeOffIcon,
  PencilIcon,
} from '@heroicons/react/solid'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { PostComment } from 'common/comment'
import { getPostShareUrl, TopLevelPost } from 'common/src/top-level-post'
import { formatMoney } from 'common/util/format'
import { richTextToString } from 'common/util/parse'
import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { IoWarning } from 'react-icons/io5'
import { Button } from 'web/components/buttons/button'
import { CopyLinkOrShareButton } from 'web/components/buttons/copy-link-button'
import { FollowPostButton } from 'web/components/buttons/follow-post-button'
import { BackButton } from 'web/components/contract/back-button'
import { ReactButton } from 'web/components/contract/react-button'
import { Col } from 'web/components/layout/col'
import { Page } from 'web/components/layout/page'
import { Row } from 'web/components/layout/row'
import { Spacer } from 'web/components/layout/spacer'
import { setStoredContent } from 'web/components/editor/utils'
import { JsonLd } from 'web/components/JsonLd'
import { SEO } from 'web/components/SEO'
import {
  PostCommentsActivity,
  useNewPostComments,
} from 'web/components/top-level-posts/post-comments'
import DropdownMenu from 'web/components/widgets/dropdown-menu'
import {
  Content,
  TextEditor,
  useTextEditor,
} from 'web/components/widgets/editor'
import { ExpandingInput } from 'web/components/widgets/expanding-input'
import { UserAvatarAndBadge } from 'web/components/widgets/user-link'
import { useAdminOrMod } from 'web/hooks/use-admin'
import { useIsHydrated } from 'web/hooks/use-is-hydrated'
import { useSaveReferral } from 'web/hooks/use-save-referral'
import { useUser } from 'web/hooks/use-user'
import { api, APIError, report as reportContent } from 'web/lib/api/api'
import { buildPostDiscussion } from 'web/lib/json-ld'
import { getCommentsOnPost } from 'web/lib/supabase/comments'
import { getPostBySlug } from 'web/lib/supabase/posts'
import { DisplayUser, getUserById } from 'web/lib/supabase/users'
import Custom404 from 'web/pages/404'
import { PaymentsModal } from 'web/pages/payments'
import TipJar from 'web/public/custom-components/tipJar'

export async function getStaticProps(props: { params: { slug: string } }) {
  const { slug } = props.params

  try {
    const postData = await getPostBySlug(slug)
    if (!postData) {
      return { notFound: true }
    }
    const [creator, comments] = await Promise.all([
      getUserById(postData.creatorId),
      getCommentsOnPost(postData.id),
    ])
    const watched: string[] = []
    const skipped: string[] = []

    return {
      props: {
        post: postData,
        creator,
        comments,
        watched,
        skipped,
      },
    }
  } catch (e) {
    console.error('Error fetching post:', slug, e)
    return { notFound: true, revalidate: 60 }
  }
}

export async function getStaticPaths() {
  return { paths: [], fallback: 'blocking' }
}

type PostPageProps = {
  post: TopLevelPost | null
  creator: DisplayUser | null
  comments: PostComment[]
  watched?: string[] //user ids
  skipped?: string[] //user ids
}

export default function PostPage(props: PostPageProps) {
  const { post, creator } = props
  if (!post || !creator) {
    return <Custom404 />
  }
  return (
    <Page trackPageView={'post slug page'}>
      {/* Next keeps the page when a link leads from one post to another. The
          key starts the new one afresh: without it, the first post's text stays
          in the edit box and could be saved over the second. */}
      <PostPageContent key={post.id} {...props} />
    </Page>
  )
}

function PostPageContent(props: PostPageProps) {
  const { creator } = props
  const { comments: newComments } = useNewPostComments(props.post?.id ?? '_')
  const comments = [...newComments, ...props.comments]
  const [post, setPost] = useState(props.post)
  const isAdminOrMod = useAdminOrMod()
  const [editing, setEditing] = useState(false)
  const [tipping, setTipping] = useState(false)
  const currentUser = useUser()
  const userPostTipStateKey =
    currentUser && props.post
      ? `post-tip-info-${currentUser.id}-${props.post.id}`
      : 'post-tip-info-anon'
  const [userTippedAmount, setUserTippedAmount] = usePersistentInMemoryState(
    0,
    userPostTipStateKey
  )
  useSaveReferral(currentUser, {
    defaultReferrerUsername: post?.creatorUsername,
  })
  useEffect(() => {
    setPost(props.post)
  }, [props.post])

  useEffect(() => {
    if (
      !currentUser ||
      currentUser.id === props.post?.creatorId ||
      !props.post
    ) {
      setUserTippedAmount(0)
      return
    }

    let cancelled = false
    api('get-post-tip-info', {
      postId: props.post.id,
    }).then(({ amountTippedByUser }) => {
      if (cancelled) return
      setUserTippedAmount(amountTippedByUser)
    })

    return () => {
      cancelled = true
    }
  }, [currentUser, props.post])

  if (!post || !creator) return null
  const shareUrl = getPostShareUrl(post, currentUser?.username)
  const isCreator = currentUser?.id === post.creatorId
  const hasTippedPost = userTippedAmount > 0

  const handleTipSuccess = (amount: number) => {
    setUserTippedAmount((current) => current + amount)
    setPost((prevPost) =>
      prevPost
        ? { ...prevPost, tippedAmount: (prevPost.tippedAmount ?? 0) + amount }
        : null
    )
  }

  const handleReact = () => {
    if (!currentUser || !post) return
    setPost((prevPost) => {
      if (!prevPost) return null
      const newLikedByUserIds = [
        ...(prevPost.likedByUserIds ?? []),
        currentUser.id,
      ]
      return {
        ...prevPost,
        likedByUserCount: (prevPost.likedByUserCount ?? 0) + 1,
        likedByUserIds: newLikedByUserIds,
      }
    })
  }

  const handleUnreact = () => {
    if (!currentUser || !post) return
    setPost((prevPost) => {
      if (!prevPost) return null
      const newLikedByUserIds =
        prevPost.likedByUserIds?.filter((id) => id !== currentUser.id) ?? []
      return {
        ...prevPost,
        likedByUserCount: Math.max(0, (prevPost.likedByUserCount ?? 0) - 1),
        likedByUserIds: newLikedByUserIds,
      }
    })
  }

  const togglePostVisibility = async () => {
    if (!post) return
    const newVisibility = post.visibility === 'unlisted' ? 'public' : 'unlisted'
    try {
      await api('update-post', {
        id: post.id,
        visibility: newVisibility,
      })
      setPost((prevPost) =>
        prevPost ? { ...prevPost, visibility: newVisibility } : null
      )
      toast.success(
        `Post successfully made ${
          newVisibility === 'public' ? 'public' : 'unlisted'
        }.`
      )
    } catch (error) {
      console.error('Error updating post visibility:', error)
      toast.error(
        `Failed to update post visibility. ${
          error instanceof Error ? error.message : ''
        }`
      )
    } finally {
    }
  }

  return (
    <>
      <SEO
        title={post.title}
        description={richTextToString(post.content)}
        url={'/post/' + post.slug}
        shouldIgnore={post.visibility === 'unlisted'}
      />
      <PostJsonLd post={post} comments={comments} />
      <Col className="mx-auto w-full max-w-2xl px-4 py-4 ">
        {!editing && (
          <Col>
            {/* BackButton only renders after hydration: hold its height. */}
            <Row className="h-9">
              <BackButton />
            </Row>
            <Col className="border-canvas-50 pt-4">
              <Row className=" items-center justify-between gap-1 text-2xl font-bold">
                <h1>
                  {post.title}{' '}
                  {post.visibility === 'unlisted' && (
                    <EyeOffIcon className="inline-block h-4 w-4" />
                  )}
                </h1>
              </Row>
              <Row className="mt-3 flex-wrap items-center gap-2">
                {post && (
                  <ReactButton
                    contentId={post.id}
                    contentCreatorId={post.creatorId}
                    user={currentUser}
                    contentType={'post'}
                    contentText={post.title}
                    trackingLocation={'post page'}
                    reactionType={'like'}
                    size={'sm'}
                    userReactedWith={
                      currentUser &&
                      post.likedByUserIds?.includes(currentUser.id)
                        ? 'like'
                        : 'none'
                    }
                    onReact={handleReact}
                    onUnreact={handleUnreact}
                    color={'gray-outline'}
                    className="!p-1.5"
                  >
                    <span className="mr-1">Like</span>
                  </ReactButton>
                )}
                <CopyLinkOrShareButton
                  color={'gray-outline'}
                  tooltip="Copy link to post"
                  url={shareUrl}
                  eventTrackingName={'copy post link'}
                >
                  <span className="ml-2">Share</span>
                </CopyLinkOrShareButton>
                {currentUser && (
                  <FollowPostButton post={post} user={currentUser} />
                )}
                {currentUser && !isCreator && (
                  <Button
                    size="sm"
                    color={hasTippedPost ? 'green-outline' : 'gray-outline'}
                    className="px-2.5 sm:px-3"
                    onClick={() => setTipping(true)}
                  >
                    <Row className="items-center gap-x-1.5 whitespace-nowrap text-xs sm:gap-x-2 sm:text-sm">
                      <TipJar
                        size={20}
                        color="currentcolor"
                        strokeWidth={1.75}
                        fill={hasTippedPost ? 'currentcolor' : 'none'}
                      />
                      {hasTippedPost
                        ? `Tipped ${formatMoney(userTippedAmount)}`
                        : 'Tip'}
                    </Row>
                  </Button>
                )}
                <span
                  className={
                    post.tippedAmount && post.tippedAmount > 0
                      ? 'text-sm font-medium text-teal-500'
                      : 'text-ink-500 text-sm font-medium'
                  }
                >
                  {post.tippedAmount && post.tippedAmount > 0 ? '+' : ''}
                  {formatMoney(post.tippedAmount ?? 0)} tips
                </span>
                {(isAdminOrMod || post.creatorId === currentUser?.id) &&
                  post && (
                    <DropdownMenu
                      ariaLabel="Post options"
                      items={[
                        {
                          name:
                            post.visibility === 'unlisted'
                              ? 'Make Public'
                              : 'Make Unlisted',
                          icon:
                            post.visibility === 'unlisted' ? (
                              <EyeOffIcon className="h-5 w-5" />
                            ) : (
                              <EyeOffIcon className="h-5 w-5" />
                            ),
                          onClick: togglePostVisibility,
                          modAction: post.creatorId !== currentUser?.id,
                        },
                        {
                          name: 'Report',
                          icon: <IoWarning className="h-5 w-5" />,
                          onClick: async () => {
                            await toast.promise(
                              reportContent({
                                contentId: post.id,
                                contentType: 'post',
                                contentOwnerId: post.creatorId,
                              }),
                              {
                                loading: 'Reporting...',
                                success: `Post reported! Admins will take a look within 24 hours.`,
                                error: `Error reporting post`,
                              }
                            )
                          },
                        },
                      ]}
                      buttonContent={<DotsHorizontalIcon className="h-5 w-5" />}
                      buttonClass="p-2"
                      menuWidth={isAdminOrMod ? 'w-48' : 'w-40'}
                    />
                  )}
              </Row>
              {currentUser && !isCreator && (
                <PaymentsModal
                  fromUser={currentUser}
                  toUser={creator}
                  setShow={setTipping}
                  show={tipping}
                  groupId={post.id}
                  postId={post.id}
                  onSuccess={handleTipSuccess}
                  defaultMessage={`Tip for post "${
                    post.title
                  }" ${getPostShareUrl(post, undefined)}`}
                />
              )}
            </Col>

            <Row className="border-canvas-50 items-center justify-between gap-4 border-b py-4">
              <UserAvatarAndBadge user={creator} />
              <PostDate time={post.createdTime} />
            </Row>
          </Col>
        )}
        <div className="bg-canvas-0 rounded-lg py-4 sm:py-0">
          <div className="flex w-full flex-col py-4">
            <RichEditPost
              post={post}
              onUpdate={setPost}
              editing={editing}
              setEditing={setEditing}
            />
          </div>
        </div>
        <Spacer h={4} />
        <PostCommentsActivity post={post} comments={comments} />
      </Col>
    </>
  )
}

// The server doesn't know the viewer's timezone, so it can write the day before
// or after. The new key replaces its text with the viewer's date once React has
// hydrated.
function PostDate(props: { time: number }) {
  const isHydrated = useIsHydrated()
  return (
    <span
      key={String(isHydrated)}
      suppressHydrationWarning
      className="text-ink-700"
    >
      {new Date(props.time).toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })}
    </span>
  )
}

function RichEditPost(props: {
  post: TopLevelPost
  children?: React.ReactNode
  onUpdate?: (post: TopLevelPost) => void
  editing: boolean
  setEditing: (isEditing: boolean) => void
}) {
  const { post, children, onUpdate, editing, setEditing } = props
  const user = useUser()
  const canEdit = user?.id === post.creatorId
  const [editableTitle, setEditableTitle] = useState(post.title)
  const [isSaving, setIsSaving] = useState(false)

  const editor = useTextEditor({
    defaultValue: post.content,
    key: `post ${post?.id || ''}`,
    size: 'lg',
  })

  return editing ? (
    <>
      <ExpandingInput
        maxLength={480} // the API's limit for an edit
        value={editableTitle}
        onChange={(e) => setEditableTitle(e.target.value || '')}
        placeholder="Post title"
        className="mb-2 text-2xl font-bold"
      />
      <TextEditor editor={editor} />
      <Spacer h={2} />
      <Row className="gap-2">
        <Button
          color="gray"
          onClick={() => {
            setEditing(false)
            setEditableTitle(post.title)
            if (editor) setStoredContent(editor, post.content)
            editor?.commands.focus('end')
          }}
        >
          Cancel
        </Button>
        <Button
          loading={isSaving}
          disabled={!editableTitle}
          onClick={async () => {
            if (!editor) return
            setIsSaving(true)
            try {
              const { post: updatedPost } = await api('update-post', {
                id: post.id,
                title: editableTitle,
                content: editor.getJSON(),
              })
              onUpdate?.(updatedPost)
              setEditing(false)
            } catch (e) {
              console.error(e)
              toast.error(
                e instanceof APIError
                  ? e.message
                  : 'There was an error saving the post, please try again'
              )
            }
            setIsSaving(false)
          }}
        >
          Save
        </Button>
      </Row>
    </>
  ) : (
    <Col className="gap-2">
      <Content size="lg" content={post.content} />
      {canEdit && (
        <Row className="place-content-end">
          <Button
            aria-label="Edit post"
            color="gray-white"
            size="xs"
            onClick={() => {
              setEditableTitle(post.title)
              setEditing(true)
              editor?.commands.focus('end')
            }}
          >
            <PencilIcon className="inline h-4 w-4" />
          </Button>
          {children}
        </Row>
      )}
    </Col>
  )
}

function PostJsonLd(props: { post: TopLevelPost; comments: PostComment[] }) {
  const { post, comments } = props
  const filteredComments = comments
    .filter((c) => !c.deleted && !c.hidden && c.visibility !== 'unlisted')
    .filter((c) => !c.replyToCommentId)

  const data = buildPostDiscussion({
    title: post.title,
    body: richTextToString(post.content),
    url: `https://manifold.markets/post/${post.slug}`,
    creatorName: post.creatorName,
    creatorUsername: post.creatorUsername,
    createdTime: post.createdTime,
    commentCount: filteredComments.length,
    visibility: post.visibility,
    comments: filteredComments.slice(0, 5).map((c) => ({
      text: richTextToString(c.content),
      authorName: c.userName,
      authorUsername: c.userUsername,
      createdTime: c.createdTime,
    })),
  })

  return <JsonLd data={data} id="post" />
}
