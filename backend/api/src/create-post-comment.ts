import { APIError, APIHandler } from './helpers/endpoint'
import { PostComment } from 'common/comment'
import {
  newAccountGateMessage,
  passesNewAccountGate,
} from 'shared/new-account-gate'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  getUser,
  getPrivateUser,
  revalidateStaticProps,
  sanitizeJsonContent,
} from 'shared/utils'
import { getPost } from 'shared/supabase/posts'
import { removeUndefinedProps } from 'common/util/object'
import { log } from 'shared/monitoring/log'
import { broadcastNewPostComment } from 'shared/websockets/helpers'
import { nanoid } from 'common/util/random'
import { compact } from 'lodash'
import { parseMentions } from 'common/util/parse'
import { createCommentOnPostNotification } from 'shared/notifications/create-new-contract-comment-notif'
import { TopLevelPost } from 'common/top-level-post'
import { followPostInternal } from './follow-post'

export const createPostComment: APIHandler<'create-post-comment'> =
  onlyUsersWhoCanPerformAction('comment', async (props, auth) => {
    const { postId, content, replyToCommentId } = props

    const creator = await getUser(auth.uid)
    if (!creator) throw new APIError(401, 'Your account was not found')
    if (creator.userDeleted) throw new APIError(403, 'Your account is deleted')

    // Forum comments share the new-account social gate with market comments.
    if (!(await passesNewAccountGate(createSupabaseDirectClient(), creator))) {
      throw new APIError(403, newAccountGateMessage('Commenting on posts'))
    }

    const pg = createSupabaseDirectClient()
    const post = await getPost(pg, postId)
    if (!post) throw new APIError(404, 'Post not found')

    // A reply to a reply is stored under its thread's top-level comment, and
    // names the reply it answers.
    let threadRootId: string | undefined
    let parentReplyId: string | undefined
    if (replyToCommentId) {
      const findComment = (commentId: string) =>
        pg.oneOrNone<{ reply_to_comment_id: string | null }>(
          `select data->>'replyToCommentId' as reply_to_comment_id
           from old_post_comments
           where comment_id = $1 and post_id = $2`,
          [commentId, postId]
        )
      const repliedComment = await findComment(replyToCommentId)
      if (!repliedComment) {
        throw new APIError(404, 'Comment to reply to not found')
      }
      threadRootId = replyToCommentId
      if (repliedComment.reply_to_comment_id) {
        threadRootId = repliedComment.reply_to_comment_id
        const root = await findComment(threadRootId)
        if (!root || root.reply_to_comment_id) {
          throw new APIError(400, 'The thread of that comment is incomplete')
        }
        parentReplyId = replyToCommentId
      }
    }

    // Check if commenter is blocked by post creator or has blocked post creator
    const privateUser = await getPrivateUser(auth.uid)
    if (!privateUser) throw new APIError(401, 'Private user data not found')

    if (privateUser.blockedUserIds.includes(post.creatorId)) {
      throw new APIError(403, `You have blocked the creator of this post`)
    }
    if (privateUser.blockedByUserIds.includes(post.creatorId)) {
      throw new APIError(
        403,
        `You have been blocked by the creator of this post`
      )
    }

    const commentObjectForDataColumn: Omit<PostComment, 'createdTime'> = {
      id: nanoid(8),
      userId: creator.id,
      content: sanitizeJsonContent(content),
      userName: creator.name,
      userUsername: creator.username,
      userAvatarUrl: creator.avatarUrl,
      replyToCommentId: threadRootId,
      parentReplyId,
      visibility: post.visibility,
      postId: post.id,
      commentType: 'post',
    }

    const cleanedCommentData = removeUndefinedProps(commentObjectForDataColumn)

    try {
      const result = await pg.one(
        `INSERT INTO old_post_comments (comment_id, post_id, user_id, data)
       VALUES ($1, $2, $3, $4)
       RETURNING comment_id, created_time, data`,
        [commentObjectForDataColumn.id, post.id, creator.id, cleanedCommentData]
      )

      const comment: PostComment = {
        ...(result.data as Omit<PostComment, 'id' | 'createdTime'>),
        id: result.comment_id,
        createdTime: new Date(result.created_time).getTime(),
      }
      broadcastNewPostComment(post.id, post.visibility, creator, comment)

      return {
        result: { comment },
        continue: async () => {
          await followPostInternal(pg, post.id, creator.id)
          await revalidatePost(post)
          // Handle notifications
          try {
            let repliedUserId: string | undefined = undefined
            const answeredId = comment.parentReplyId ?? comment.replyToCommentId
            if (answeredId) {
              const repliedCommentData = await pg.oneOrNone<{
                data: PostComment
              }>(`SELECT data FROM old_post_comments WHERE comment_id = $1`, [
                answeredId,
              ])
              if (repliedCommentData) {
                repliedUserId = repliedCommentData.data.userId
              }
            }

            const mentionedUserIds = compact(parseMentions(comment.content))

            await createCommentOnPostNotification(
              pg,
              comment,
              post,
              creator,
              repliedUserId,
              mentionedUserIds
            )
          } catch (notificationError) {
            log.error('Failed to send post comment notifications', {
              error: notificationError,
              postId: post.id,
              commentId: comment.id,
              creatorId: creator.id,
            })
          }
        },
      }
    } catch (error) {
      log.error('Failed to create post comment', {
        error,
        postId,
        userId: creator.id,
      })
      throw new APIError(500, 'Failed to create comment')
    }
  })

export const revalidatePost = async (post: TopLevelPost) => {
  // Revalidate the post page
  const path = `/post/${post.slug}`
  revalidateStaticProps(path)
}
