import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { PostComment } from 'common/comment'
import { uniqBy } from 'lodash'
import { useEffect, useMemo, useState } from 'react'
import { getPostComment } from 'web/lib/supabase/comments'
import { useHashInUrlPageRouter } from './use-hash-in-url-page-router'

export function usePostComments(
  postId: string | undefined,
  staticComments: PostComment[]
) {
  const highlightedCommentId = useHashInUrlPageRouter('')
  const [newComments, setNewComments] = useState<PostComment[]>([])

  useApiSubscription({
    topics: [`post/${postId}/new-comment`],
    enabled: !!postId,
    onBroadcast: ({ data }) =>
      setNewComments((current) => [data.comment as PostComment, ...current]),
  })

  const comments = useMemo(() => {
    const extra = newComments.filter((c) => c.postId === postId)
    return extra.length
      ? uniqBy([...extra, ...staticComments], 'id')
      : staticComments
  }, [newComments, postId, staticComments])

  // A notification can beat static regeneration or open a prefetched page.
  // Once the reply arrives, its parent may also be missing from the snapshot.
  const missingId = getMissingCommentId(comments, highlightedCommentId)

  useEffect(() => {
    if (!postId || !missingId) return
    let cancelled = false
    getPostComment(postId, missingId)
      .then((comment) => {
        if (!cancelled && comment) {
          setNewComments((current) => [comment, ...current])
        }
      })
      .catch(console.error)
    return () => {
      cancelled = true
    }
  }, [postId, missingId])

  return { comments, highlightedCommentId }
}

function getMissingCommentId(comments: PostComment[], id?: string) {
  if (!id) return
  const target = comments.find((c) => c.id === id)
  if (!target) return id
  const parentId = target.replyToCommentId
  if (parentId && !comments.some((c) => c.id === parentId)) return parentId
}
