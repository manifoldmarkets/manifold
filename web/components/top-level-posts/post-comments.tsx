import {
  DotsHorizontalIcon,
  EyeIcon,
  EyeOffIcon,
  LinkIcon,
  PencilIcon,
  ReplyIcon,
} from '@heroicons/react/outline'
import { Editor, JSONContent } from '@tiptap/core'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import clsx from 'clsx'
import { APIError } from 'common/api/utils'
import { MAX_COMMENT_LENGTH, PostComment } from 'common/comment'
import { buildReplyTree, countReplies } from 'common/comment-tree'
import { getPostCommentShareUrl, TopLevelPost } from 'common/top-level-post'
import { User } from 'common/user'
import { buildArray } from 'common/util/array'
import { Dictionary, groupBy, sortBy } from 'lodash'
import { useRouter } from 'next/router'
import { ReactNode, useEffect, useRef, useState } from 'react'
import { toast } from 'react-hot-toast'
import { IconButton } from 'web/components/buttons/button'
import {
  CommentInput,
  CommentInputTextArea,
} from 'web/components/comments/comment-input'
import { CommentReplyTree } from 'web/components/comments/comment-reply-tree'
import { ReplyToggle } from 'web/components/comments/reply-toggle'
import { ReactButton } from 'web/components/contract/react-button'
import { CopyLinkDateTimeComponent } from 'web/components/feed/copy-link-date-time'
import { Col } from 'web/components/layout/col'
import { Modal } from 'web/components/layout/modal'
import { Row } from 'web/components/layout/row'
import { UserHovercard } from 'web/components/user/user-hovercard'
import { Avatar } from 'web/components/widgets/avatar'
import DropdownMenu, {
  DropdownItem,
} from 'web/components/widgets/dropdown-menu'
import { Content, useTextEditor } from 'web/components/widgets/editor'
import { Title } from 'web/components/widgets/title'
import { Tooltip } from 'web/components/widgets/tooltip'
import { UserLink } from 'web/components/widgets/user-link'
import { useAdminOrMod } from 'web/hooks/use-admin'
import { isBlocked, usePrivateUser, useUser } from 'web/hooks/use-user'
import { useDisplayUserById } from 'web/hooks/use-user-supabase'
import { api } from 'web/lib/api/api'
import { firebaseLogin } from 'web/lib/firebase/users'
import { track } from 'web/lib/service/analytics'
import { getCommentsOnPost } from 'web/lib/supabase/comments'
import { copyToClipboard } from 'web/lib/util/copy'
import { safeLocalStorage } from 'web/lib/util/local'
import { scrollIntoViewCentered } from 'web/lib/util/scroll'

const roundThreadColor = 'border-ink-100 dark:border-ink-200'
const threadLineColor = 'bg-ink-200'

export function PostCommentsActivity(props: {
  post: TopLevelPost
  comments: PostComment[]
}) {
  const { post, comments } = props
  const commentsByUserId = groupBy(comments, (c) => c.userId)
  const commentsByParentId = groupBy(comments, (c) => c.replyToCommentId ?? '_')
  const topLevelComments = sortBy(commentsByParentId['_'] ?? [], (c) =>
    c.hidden ? 0 : -c.createdTime
  )

  return (
    <Col>
      <PostCommentInput post={post} />
      {topLevelComments.map((parent) => (
        <PostCommentThread
          key={parent.id}
          post={post}
          parentComment={parent}
          threadComments={sortBy(
            commentsByParentId[parent.id] ?? [],
            (c) => c.createdTime
          )}
          commentsByUserId={commentsByUserId}
        />
      ))}
    </Col>
  )
}

export function PostCommentThread(props: {
  post: TopLevelPost
  threadComments: PostComment[]
  parentComment: PostComment
  commentsByUserId: Dictionary<PostComment[]>
}) {
  const { post, threadComments, parentComment } = props
  // The comment being replied to, while its reply input is open
  const [replyTo, setReplyTo] = useState<PostComment>()
  const [collapsedIds, setCollapsedIds] = useState<string[]>([])
  const isCollapsed = (id: string) => collapsedIds.includes(id)
  const toggleCollapsed = (id: string) =>
    setCollapsedIds((ids) =>
      ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id]
    )

  function scrollAndOpenReplyInput(comment: PostComment) {
    setCollapsedIds((ids) => ids.filter((id) => id !== comment.id))
    setReplyTo(comment)
  }

  const replyTree = buildReplyTree(threadComments)

  const replyInput = replyTo && (
    <Col className="relative ml-6 pt-3">
      <PostCommentInput
        key={replyTo.id}
        post={post}
        parentCommentId={replyTo.id}
        replyToUser={{ id: replyTo.userId, username: replyTo.userUsername }}
        onSubmitComment={() => setReplyTo(undefined)}
      />
    </Col>
  )

  return (
    <Col className="relative w-full items-stretch pb-4">
      <PostCommentItem
        post={post}
        comment={parentComment}
        onReplyClick={scrollAndOpenReplyInput}
        hasShownReplies={replyTree.length > 0}
      />
      <CommentReplyTree
        nodes={replyTree}
        lineClassName={threadLineColor}
        isCollapsed={isCollapsed}
        renderComment={(node) => {
          const { comment, children } = node
          return (
            <PostCommentItem
              indent
              post={post}
              comment={comment}
              onReplyClick={scrollAndOpenReplyInput}
              hasShownReplies={children.length > 0 && !isCollapsed(comment.id)}
              replyToggle={
                <ReplyToggle
                  seeReplies={!isCollapsed(comment.id)}
                  numComments={countReplies(node)}
                  onSeeReplyClick={() => toggleCollapsed(comment.id)}
                />
              }
            />
          )
        }}
        renderAfterReplies={(comment) =>
          comment.id === replyTo?.id && replyInput
        }
      />
      {replyTo?.id === parentComment.id && replyInput}
    </Col>
  )
}

export function PostCommentInput(props: {
  post: TopLevelPost
  parentCommentId?: string
  replyToUser?: { id: string; username: string }
  onSubmitComment?: () => void
}) {
  const user = useUser()
  const privateUser = usePrivateUser()

  const { post, parentCommentId, replyToUser } = props

  async function onSubmitComment(editor: Editor) {
    if (!user) {
      track('sign in to comment')
      await firebaseLogin()
      return
    }

    try {
      await api('create-post-comment', {
        postId: post.id,
        content: editor.getJSON(),
        replyToCommentId: parentCommentId,
      })

      track('post message', {
        user,
        surfaceId: post.id,
        replyToCommentId: parentCommentId,
      })

      props.onSubmitComment?.()
    } catch (e) {
      console.error(e)
      if (e instanceof APIError) {
        toast.error(e.message)
      } else {
        toast.error('Error submitting comment. Try again?')
      }
      throw e
    }
  }

  return (
    <CommentInput
      autoFocus={false}
      replyToUserInfo={replyToUser}
      parentCommentId={parentCommentId}
      onSubmitComment={onSubmitComment}
      pageId={post.id}
      placeholder="Add your comment"
      blocked={isBlocked(privateUser, post.creatorId)}
      commentTypes={['top-level-post']}
    />
  )
}

export function PostCommentItem(props: {
  post: TopLevelPost
  comment: PostComment
  indent?: boolean
  probAtCreatedTime?: number
  onReplyClick?: (comment: PostComment) => void
  hasShownReplies?: boolean
  replyToggle?: ReactNode
}) {
  const { post, comment, indent, onReplyClick, hasShownReplies, replyToggle } =
    props
  const { userId, userUsername, userName, userAvatarUrl, createdTime } = comment
  const user = useUser()
  const displayUser = useDisplayUserById(userId)
  const isAdminOrMod = useAdminOrMod()
  const commentRef = useRef<HTMLDivElement>(null)
  const [highlighted, setHighlighted] = useState(false)
  const router = useRouter()
  const [optimisticallyHidden, setOptimisticallyHidden] = useState(
    comment.hidden ?? false
  )
  const [isEditing, setIsEditing] = useState(false)
  const [commentState, setCommentState] = useState(comment)

  useEffect(() => {
    if (router.asPath.endsWith(`#${comment.id}`)) {
      setHighlighted(true)
    }
  }, [comment.id, router.asPath])

  useEffect(() => {
    if (highlighted && commentRef.current) {
      scrollIntoViewCentered(commentRef.current)
    }
  }, [highlighted, commentRef.current?.id])

  const isParent = !indent

  const setContent = (content: JSONContent) => {
    setCommentState((prevState) => ({ ...prevState, content }))
  }

  const isCreator = user?.id === userId
  const canEdit = isCreator || isAdminOrMod

  const menuItems: DropdownItem[] = buildArray(
    canEdit && {
      name: 'Edit',
      icon: <PencilIcon className="h-5 w-5" />,
      onClick: () => setIsEditing(true),
      modAction: !isCreator,
    },
    {
      name: 'Copy Link',
      icon: <LinkIcon className="h-5 w-5" />,
      onClick: () => {
        copyToClipboard(getPostCommentShareUrl(post, comment.id))
        toast.success('Link copied to clipboard')
      },
    },
    isAdminOrMod && {
      name: optimisticallyHidden ? 'Unhide comment' : 'Hide comment',
      icon: optimisticallyHidden ? (
        <EyeIcon className="h-5 w-5" />
      ) : (
        <EyeOffIcon className="h-5 w-5" />
      ),
      modAction: true,
      onClick: async () => {
        const currentlyHidden = optimisticallyHidden
        setOptimisticallyHidden(!currentlyHidden)
        try {
          await api('update-post-comment', {
            commentId: comment.id,
            postId: post.id,
            hidden: !currentlyHidden,
          })
          toast.success(
            !currentlyHidden ? 'Comment hidden' : 'Comment unhidden'
          )
        } catch (e) {
          setOptimisticallyHidden(currentlyHidden)
          toast.error('Error hiding/unhiding comment')
          console.error(e)
        }
      },
    }
  )

  return (
    <Col id={comment.id} ref={commentRef} className="group">
      <Row className={clsx(isParent ? 'gap-2' : 'gap-1')}>
        <Row className="relative">
          {!isParent && (
            <div
              className={clsx(
                roundThreadColor,
                '-mt-4 ml-4 h-6 w-4 rounded-bl-xl border-b-2 border-l'
              )}
            />
          )}
          <UserHovercard userId={userId} className="z-10 self-start">
            <Avatar
              username={userUsername}
              size={isParent ? 'sm' : '2xs'}
              avatarUrl={userAvatarUrl}
              entitlements={displayUser?.entitlements}
              displayContext="posts"
            />
          </UserHovercard>
          {hasShownReplies && (
            <span
              className={clsx(
                threadLineColor,
                'absolute bottom-0 top-5 w-0.5',
                isParent ? 'left-4' : 'left-11'
              )}
              aria-hidden="true"
            />
          )}
        </Row>
        <Col
          className={clsx(
            'grow rounded-lg rounded-tl-none px-3 pb-0.5 pt-1 transition-colors',
            highlighted
              ? 'bg-primary-100 border-primary-300 border-2'
              : 'bg-canvas-50'
          )}
        >
          <div className="text-ink-500 mt-0.5 flex items-center justify-between text-sm">
            <Row className="gap-1">
              <UserHovercard userId={userId}>
                <UserLink
                  user={{
                    id: userId,
                    name: userName,
                    username: userUsername,
                  }}
                  className={'text-ink-600 font-semibold '}
                />
              </UserHovercard>
            </Row>
            {comment.editedTime && (
              <span className="ml-1   text-sm"> (edited)</span>
            )}
            <CopyLinkDateTimeComponent
              prefix={'post'}
              slug={post.slug}
              size={'sm'}
              createdTime={comment.editedTime ?? createdTime}
              elementId={comment.id}
            />

            <DropdownMenu
              items={menuItems}
              buttonContent={<DotsHorizontalIcon className="h-5 w-5" />}
              menuWidth={isAdminOrMod ? 'w-48' : 'w-40'}
              buttonClass="px-1 py-0"
              className="ml-auto self-start"
            />
          </div>
          <HideableContent
            comment={commentState}
            optimisticallyHidden={optimisticallyHidden}
          />
          <Row className="text-ink-500 mt-2 w-full items-center justify-end gap-1 text-xs">
            <div className="mr-auto">{replyToggle}</div>
            <ReactButton
              contentId={comment.id}
              contentCreatorId={comment.userId}
              user={user}
              contentType={'comment'}
              reactionType={'like'}
              contentText={`comment by ${comment.userName}`}
              trackingLocation={'post comment item'}
              size={'xs'}
              className={'text-gray-500'}
              postId={post.id}
            />
            {onReplyClick && (
              <Tooltip text="Reply" placement="bottom">
                <IconButton
                  aria-label="Reply to comment"
                  size="xs"
                  onClick={() => onReplyClick(comment)}
                  className="hover:text-primary-700"
                >
                  <ReplyIcon className="h-5 w-5" />
                </IconButton>
              </Tooltip>
            )}
          </Row>
        </Col>
      </Row>
      {isEditing && (
        <EditPostCommentModal
          comment={commentState}
          setContent={setContent}
          post={post}
          open={isEditing}
          setOpen={setIsEditing}
          user={user}
        />
      )}
    </Col>
  )
}

function HideableContent(props: {
  comment: PostComment
  optimisticallyHidden?: boolean
}) {
  const { comment, optimisticallyHidden } = props
  const { content } = comment
  const dislikes = comment.dislikes ?? 0
  const likes = comment.likes ?? 0
  const majorityDislikes = dislikes > 10 && dislikes / (likes + dislikes) >= 0.8

  const hidden = optimisticallyHidden ?? comment.hidden
  const initiallyHidden = majorityDislikes || hidden
  const [showHidden, setShowHidden] = useState(false)

  return initiallyHidden && !showHidden ? (
    <div
      className="hover text-ink-600 text-sm font-thin italic hover:cursor-pointer"
      onClick={() => {
        setShowHidden(!showHidden)
      }}
    >
      Comment hidden
    </div>
  ) : (
    <Content size="sm" className="mt-1 grow" content={content} />
  )
}

export const useNewPostComments = (postId: string) => {
  const [comments, setComments] = useState<PostComment[]>([])

  useApiSubscription({
    topics: [`post/${postId}/new-comment`],
    onBroadcast: (data) =>
      setComments((c) => [...c, data.data.comment as PostComment]),
  })

  return { comments }
}

export const usePostComments = (postId: string, afterTime?: string) => {
  const [comments, setComments] = useState<PostComment[]>([])

  useEffect(() => {
    getCommentsOnPost(postId, afterTime).then((comments) => {
      setComments(comments)
    })
  }, [postId, afterTime])

  return { comments }
}

function EditPostCommentModal(props: {
  comment: PostComment
  setContent: (content: JSONContent) => void
  post: TopLevelPost
  open: boolean
  setOpen: (open: boolean) => void
  user: User | null | undefined
}) {
  const key = `edit post comment ${props.comment.id}`
  const { comment, user, post, setContent, open, setOpen } = props
  const [isSubmitting, setIsSubmitting] = useState(false)

  const editor = useTextEditor({
    key,
    size: 'sm',
    max: MAX_COMMENT_LENGTH,
    defaultValue: comment.content,
    placeholder: 'Edit your comment',
  })

  useEffect(() => {
    if (open) {
      editor?.commands.focus('end')
    }
  }, [editor, open])

  const submitComment = async () => {
    if (!editor || editor.isEmpty || isSubmitting || !user) return
    setIsSubmitting(true)
    editor.commands.focus('end')
    if (editor.state.selection.empty) {
      editor.commands.insertContent(' ')
      const endPos = editor.state.selection.from
      editor.commands.deleteRange({ from: endPos - 1, to: endPos })
    }

    const newContent = editor.getJSON()

    await toast.promise(
      api('edit-post-comment', {
        commentId: comment.id,
        postId: post.id,
        content: newContent,
      }),
      {
        loading: 'Updating comment...',
        success: () => {
          setContent(newContent)
          if (editor && !editor.isDestroyed) {
            editor.commands.clearContent(true)
          }
          safeLocalStorage?.removeItem(`text ${key}`)
          setOpen(false)
          return 'Comment updated!'
        },
        error: (e) => {
          console.error('Error editing comment', e)
          return 'Failed to edit comment. Please try again.'
        },
      }
    )
    setIsSubmitting(false)
  }

  return (
    <Modal open={open} setOpen={setOpen}>
      <Col className={'bg-canvas-50 rounded-md p-4'}>
        <Title>Edit Comment</Title>
        <CommentInputTextArea
          autoFocus={true}
          editor={editor}
          user={user}
          submit={submitComment}
          isSubmitting={isSubmitting}
          submitOnEnter={true}
        />
      </Col>
    </Modal>
  )
}
