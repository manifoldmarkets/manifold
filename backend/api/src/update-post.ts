import { isAdminId, isModId } from 'common/envs/constants'
import { convertPost, TopLevelPost } from 'common/top-level-post'
import { removeUndefinedProps } from 'common/util/object'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getPost } from 'shared/supabase/posts'
import { updateData } from 'shared/supabase/utils'
import { sanitizeJsonContent } from 'shared/utils'
import { revalidatePost } from './create-post-comment'
import {
  APIError,
  APIHandler,
  requireSignedInSession,
} from './helpers/endpoint'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'

export const updatePost: APIHandler<'update-post'> =
  onlyUsersWhoCanPerformAction('post', async (props, auth) => {
    const { id, title, content, visibility } = props
    const pg = createSupabaseDirectClient()
    // Checked and written against the locked row. A mod can unlist the post
    // while this request runs, and their unlisting has to stand.
    const { post, updatedPost } = await pg.tx(async (tx) => {
      const post = await getPost(tx, id, true)
      if (!post) throw new APIError(404, 'Post not found')
      const isAuthor = post.creatorId === auth.uid
      const isStaff = isAdminId(auth.uid) || isModId(auth.uid)
      if (!isAuthor) {
        if (!isStaff)
          throw new APIError(
            403,
            'You are not allowed to change this post unless you are the creator, an admin, or a mod.'
          )
        requireSignedInSession(auth, "edit someone else's post")
      }
      // Announcements and changelog posts speak for Manifold, and an
      // announcement still going out takes its text from the post. Editing
      // one needs a session, for its author too.
      if (post.isAnnouncement || post.isChangeLog)
        requireSignedInSession(auth, 'edit an announcement or changelog post')

      const newData: Partial<TopLevelPost> = removeUndefinedProps({
        id,
        title,
        content: content ? sanitizeJsonContent(content) : undefined,
      })

      if (visibility === 'public') {
        // Previously unlisted by a mod.
        if (
          post.visibility === 'unlisted' &&
          !!post.unlistedById &&
          post.unlistedById !== auth.uid
        ) {
          if (!isStaff)
            throw new APIError(
              403,
              'This post was last unlisted by a mod. Only they can unlist it again or change its visibility.'
            )
          requireSignedInSession(auth, 'restore a post unlisted by a moderator')
        }
        newData.visibility = 'public'
      } else if (visibility === 'unlisted') {
        newData.visibility = 'unlisted'
        // Record who unlisted it only when this request does the unlisting.
        // An author who edits a post a mod unlisted, or unlists it again,
        // does not become the one who unlisted it.
        if (post.visibility !== 'unlisted' || !isAuthor)
          newData.unlistedById = auth.uid
      }

      const updatedPost = await updateData(tx, 'old_posts', 'id', {
        id,
        ...newData,
      })
      return { post, updatedPost }
    })
    await revalidatePost(post)
    return { post: convertPost(updatedPost) }
  })
