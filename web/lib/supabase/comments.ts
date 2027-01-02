import { PostComment } from 'common/comment'
import { convertContractComment } from 'common/supabase/comments'
import { Row, run } from 'common/supabase/utils'
import { filterDefined } from 'common/util/array'
import { chunk } from 'lodash'
import { db } from './db'

// Most comments have no `deleted` field: it is only written when one is
// deleted. In SQL, `not deleted = 'true'` is unknown when the field is missing,
// and so leaves those comments out.
const NOT_DELETED = 'data->>deleted.eq.false,data->>deleted.is.null'

export async function getComment(commentId: string) {
  const res = await db
    .from('contract_comments')
    .select()
    .eq('comment_id', commentId)
    .single()

  if (res.error) {
    return null
  }

  return convertContractComment(res.data)
}

export async function getCommentThread(commentId: string) {
  const comment = await getComment(commentId)
  if (!comment) return null

  if (comment.replyToCommentId) {
    const [parentComment, { data }] = await Promise.all([
      getComment(comment.replyToCommentId),
      run(
        db
          .from('contract_comments')
          .select()
          .eq('contract_id', comment.contractId)
          .not('data->>replyToCommentId', 'is', null)
          .or(NOT_DELETED)
          .in('data->>replyToCommentId', [comment.replyToCommentId])
          .order('created_time', { ascending: true })
      ),
    ])
    console.log('parentComment', parentComment)
    console.log('data', data)
    return filterDefined([parentComment, ...data.map(convertContractComment)])
  }

  const { data } = await run(
    db
      .from('contract_comments')
      .select()
      .eq('contract_id', comment.contractId)
      .not('data->>replyToCommentId', 'is', null)
      .or(NOT_DELETED)
      .in('data->>replyToCommentId', [commentId])
      .order('created_time', { ascending: true })
  )
  console.log('comment', comment)
  console.log('data', data)
  return filterDefined([comment, ...data.map(convertContractComment)])
}

export async function getAllCommentRows(limit: number) {
  const { data } = await run(
    db
      .from('contract_comments')
      .select('*')
      .or(NOT_DELETED)
      .order('created_time', {
        ascending: false,
      })
      .limit(limit)
  )
  return data
}

export async function getCommentRows(contractId: string) {
  const { data } = await run(
    db
      .from('contract_comments')
      .select()
      .eq('contract_id', contractId)
      .or(NOT_DELETED)
      .order('created_time', { ascending: false })
  )
  return data
}

export async function getNewCommentRows(
  contractId: string,
  afterTime: string,
  userId?: string
) {
  let q = db
    .from('contract_comments')
    .select()
    .eq('contract_id', contractId)
    .gt('created_time', afterTime)
    .or(NOT_DELETED)
    .order('created_time', { ascending: false })

  if (userId) q = q.eq('user_id', userId)

  const { data } = await run(q)
  return data
}

export async function getRecentCommentsOnContracts(
  contractIds: string[],
  limit: number
) {
  const chunks = chunk(contractIds, 100)
  const rows = await Promise.all(
    chunks.map(async (ids: string[]) => {
      const { data } = await run(
        db
          .from('contract_comments')
          .select()
          .in('contract_id', ids)
          .or(NOT_DELETED)
          .limit(limit)
          .order('created_time', { ascending: false })
      )
      return data
    })
  )
  return rows.flat().map((r) => convertContractComment(r))
}

export async function getNumContractComments(contractId: string) {
  const { count } = await run(
    db
      .from('contract_comments')
      .select('*', { head: true, count: 'exact' })
      .eq('contract_id', contractId)
      .or(NOT_DELETED)
  )
  return count ?? 0
}
export async function getNumPostComments(postId: string) {
  const { count } = await run(
    db
      .from('old_post_comments')
      .select('*', { head: true, count: 'exact' })
      .eq('post_id', postId)
  )
  return count ?? 0
}

export async function getPostCommentRows(postId: string, afterTime?: string) {
  let q = db
    .from('old_post_comments')
    .select()
    .eq('post_id', postId)
    .order('created_time', { ascending: false } as any)

  if (afterTime) q = q.gt('created_time', afterTime)

  const { data } = await run(q)
  return data
}

const convertPostComment = (row: Row<'old_post_comments'>): PostComment => ({
  ...(row.data as PostComment),
  id: row.comment_id,
  postId: row.post_id,
  createdTime: row.created_time ? Date.parse(row.created_time) : 0,
})

export async function getCommentsOnPost(postId: string, afterTime?: string) {
  const rows = await getPostCommentRows(postId, afterTime)
  return rows.map(convertPostComment)
}

export async function getPostComment(postId: string, commentId: string) {
  const { data } = await run(
    db
      .from('old_post_comments')
      .select()
      .eq('post_id', postId)
      .eq('comment_id', commentId)
  )
  return data[0] ? convertPostComment(data[0]) : null
}
