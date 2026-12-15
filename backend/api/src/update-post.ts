import { isAdminId, isModId } from 'common/envs/constants'
import { convertPost } from 'common/top-level-post'
import { removeUndefinedProps } from 'common/util/object'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getPost } from 'shared/supabase/posts'
import { updateData } from 'shared/supabase/utils'
import { sanitizeJsonContent } from 'shared/utils'
import { revalidatePost } from './create-post-comment'
import { APIError, APIHandler } from './helpers/endpoint'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'

export const updatePost: APIHandler<'update-post'> =
  onlyUsersWhoCanPerformAction('post', async (props, auth) => {
    const { id, title, content, visibility } = props
    const pg = createSupabaseDirectClient()
    const updatedPost = await pg.tx(async (tx) => {
      // Concurrent edits must agree on who first unlisted the post.
      const post = await getPost(tx, id, true)
      if (!post) throw new APIError(404, 'Post not found')
      const canModerate = isAdminId(auth.uid) || isModId(auth.uid)
      if (!canModerate && post.creatorId !== auth.uid) {
        throw new APIError(
          403,
          'You are not allowed to change this post unless you are the creator, an admin, or a mod.'
        )
      }

      if (
        visibility === 'public' &&
        post.visibility === 'unlisted' &&
        post.unlistedById &&
        post.unlistedById !== auth.uid &&
        !canModerate
      ) {
        throw new APIError(
          403,
          'This post was last unlisted by a mod. Only they can unlist it again or change its visibility.'
        )
      }

      const newVisibility =
        visibility !== post.visibility ? visibility : undefined
      const update = removeUndefinedProps({
        id,
        title,
        content: content ? sanitizeJsonContent(content) : undefined,
        visibility: newVisibility,
        unlistedById: newVisibility === 'unlisted' ? auth.uid : undefined,
      })
      return updateData(tx, 'old_posts', 'id', update)
    })

    const post = convertPost(updatedPost)
    await revalidatePost(post)
    return { post }
  })
