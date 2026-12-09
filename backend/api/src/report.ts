import {
  isMarketCommentPostId,
  materializeSocialPost,
} from 'shared/social-discussion'
import {
  getSocialRow,
  limitSocialWrite,
  socialAuthor,
} from 'shared/social-posts'
import { z } from 'zod'
import type { ReportProps } from 'common/src/report'
import { APIError, authEndpoint, validate } from './helpers/endpoint'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const schema: z.ZodSchema<ReportProps> = z
  .object({
    contentOwnerId: z.string(),
    contentType: z.enum(['user', 'comment', 'contract', 'post', 'social_post']),
    contentId: z.string(),
    description: z.string().optional(),
    parentId: z.string().optional(),
    parentType: z.enum(['contract', 'post']).optional(),
  })
  .strict()

// abusable: people can report the wrong person, that didn't write the comment
// but in practice we check it manually and nothing bad happens to them automatically
export const report = authEndpoint(async (req, auth) => {
  const {
    contentOwnerId,
    contentType,
    contentId,
    description,
    parentId,
    parentType,
  } = validate(schema, req.body)

  const pg = createSupabaseDirectClient()

  if (contentType === 'social_post') {
    await socialAuthor(auth.uid)
    await pg.tx(async (tx) => {
      // A reported comment that is on Yap without a post of its own gets one,
      // so the report names something that stays put for whoever reviews it.
      const post = isMarketCommentPostId(contentId)
        ? await materializeSocialPost(tx, contentId)
        : await getSocialRow(tx, contentId)
      if (post.deleted_time) throw new APIError(404, 'Post has been removed')
      if (post.user_id === auth.uid)
        throw new APIError(400, 'You cannot report your own post')
      await limitSocialWrite(tx, auth.uid, 'report', 20)
      await tx.none(
        `insert into reports(user_id, content_owner_id, content_type, content_id, description)
        values ($1,$2,'social_post',$3,$4)`,
        [auth.uid, post.user_id, contentId, description ?? null]
      )
    })
    return { success: true }
  }

  // Written with the direct client: reports is closed to the REST roles. The
  // id and created_time are always the database defaults.
  await pg.none(
    `insert into reports (user_id, content_owner_id, content_type, content_id, description, parent_id, parent_type)
    values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      auth.uid,
      contentOwnerId,
      contentType,
      contentId,
      description ?? null,
      parentId ?? null,
      parentType ?? null,
    ]
  )

  return { success: true }
})
