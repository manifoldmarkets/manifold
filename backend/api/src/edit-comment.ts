import { validateComment, validateCommenter } from 'api/create-comment'
import { APIError, type APIHandler } from 'api/helpers/endpoint'
import { onlyUsersWhoCanPerformAction } from 'api/helpers/rate-limit'
import { JSONContent } from '@tiptap/core'
import { ContractComment } from 'common/comment'
import { Contract, contractPath } from 'common/contract'
import { isAdminId, isModId } from 'common/envs/constants'
import { getComment } from 'shared/supabase/contract-comments'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import { updateData } from 'shared/supabase/utils'
import { revalidateStaticProps } from 'shared/utils'
import { syncSocialPostFromComment } from 'shared/social-discussion'
import { lockSocialThread } from 'shared/social-posts'

export const editComment: APIHandler<'edit-comment'> =
  onlyUsersWhoCanPerformAction('comment', async (props, auth) => {
    const { commentId, contractId, content, html, markdown, isModComment } =
      props
    // Sent with the label and no wording, the edit changes only the label.
    // The wording stays as it is stored, whatever the page it was sent from
    // last loaded.
    const labelOnly =
      isModComment !== undefined &&
      content === undefined &&
      html === undefined &&
      markdown === undefined
    const {
      you: editor,
      contract,
      contentJson,
    } = labelOnly
      ? {
          ...(await validateCommenter(contractId, auth.uid)),
          contentJson: undefined,
        }
      : await validateComment(contractId, auth.uid, content, html, markdown)

    const pg = createSupabaseDirectClient()
    await pg.tx(async (tx) => {
      const comment = await getComment(tx, commentId, true)
      if (comment.contractId !== contractId)
        throw new APIError(400, 'Comment does not belong to this market')

      if (editor.id !== comment.userId && !isAdminId(editor.id))
        throw new APIError(403, 'User is not the creator of the comment.')

      // An edit made on the market follows the market's rules and stores the
      // document as written. If the comment is also on Yap, its copy there is
      // brought up to date in the same transaction, under the thread lock.
      const linked = await tx.oneOrNone<{ id: string }>(
        'select id from social_posts where market_comment_id=$1 and deleted_time is null',
        [commentId]
      )
      // The "Mod comment" label is the author's to turn on or off, while
      // they are a mod or admin. An edit that leaves it out, or sends it as
      // it already is, keeps it.
      const modCommentChange =
        isModComment !== undefined && isModComment !== !!comment.isModComment
          ? isModComment
          : undefined
      if (modCommentChange !== undefined) {
        if (
          editor.id !== comment.userId ||
          (!isModId(editor.id) && !isAdminId(editor.id))
        )
          throw new APIError(
            403,
            'Only a moderator can change the mod comment label, and only on their own comment'
          )
        // Mod comments stay on their market, so one that already has a copy
        // on Yap can't become one.
        if (modCommentChange && linked)
          throw new APIError(
            400,
            "This comment is on Yap, so it can't become a mod comment. Post a new mod comment instead."
          )
      }
      // Only the label was sent, and it is already as asked.
      if (!contentJson && modCommentChange === undefined) return
      if (linked) await lockSocialThread(tx, linked.id)
      await editCommentContentInternal(
        tx,
        contract,
        comment,
        editor.id,
        contentJson,
        modCommentChange
      )
      if (linked && contentJson)
        await syncSocialPostFromComment(tx, linked.id, contentJson)
    })
    await revalidateStaticProps(contractPath(contract))

    return { success: true }
  })

// Replaces a comment's content and logs the previous version. Callers
// revalidate the market page, after any enclosing transaction commits.
// isModComment sets the "Mod comment" label in the same write; left out, the
// label stays as it is. The caller checks who may set it. With no content,
// only the label is written.
export const editCommentContentInternal = async (
  pg: SupabaseDirectClient,
  contract: Contract,
  comment: ContractComment,
  editorId: string,
  content: JSONContent | undefined,
  isModComment?: boolean
) => {
  await updateData(pg, 'contract_comments', 'comment_id', {
    comment_id: comment.id,
    ...(content === undefined ? {} : { content }),
    editedTime: Date.now(),
    ...(isModComment === undefined ? {} : { isModComment }),
  })
  await pg.none(
    `
      insert into contract_comment_edits (contract_id, editor_id, comment_id, data)
      values ($1, $2, $3, $4)
      `,
    [contract.id, editorId, comment.id, comment]
  )
}
