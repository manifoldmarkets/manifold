import type { ContractComment } from 'common/comment'
import { convertContractComment } from 'common/supabase/comments'
import type { SupabaseClient } from 'common/supabase/utils'
import { richTextToString } from 'common/util/parse'
import { chunk } from 'lodash'
import type { ChartNote } from './chart-events'
import { replaySignal } from './requests'

type SourceNote = ChartNote & { comment_id: string | null }
type LinkedComment = Pick<
  ContractComment,
  'id' | 'contractId' | 'visibility' | 'hidden' | 'deleted' | 'content'
>

// A linked note's text is a copy made when it was pinned. Never export
// that snapshot if the comment was edited, moderated or can't be read.
export function currentNotes(notes: SourceNote[], comments: LinkedComment[]) {
  const byId = new Map(comments.map((comment) => [comment.id, comment]))
  return notes.flatMap((note): ChartNote[] => {
    if (note.comment_id === null) return [note]
    const comment = byId.get(note.comment_id)
    if (
      !comment ||
      comment.contractId !== note.contract_id ||
      comment.visibility !== 'public' ||
      comment.hidden ||
      comment.deleted
    )
      return []
    const text = richTextToString(comment.content).trim()
    return text ? [{ ...note, text }] : []
  })
}

export async function loadReplayNotes(
  db: SupabaseClient,
  contractId: string,
  parent: AbortSignal
) {
  const signal = replaySignal(parent, 10000)
  const { data } = await db
    .from('chart_annotations')
    .select('id,contract_id,answer_id,event_time,text,comment_id')
    .eq('contract_id', contractId)
    .order('event_time')
    .abortSignal(signal)
  if (!data) return null
  const ids = new Set(data.flatMap((n) => (n.comment_id ? [n.comment_id] : [])))
  const comments: LinkedComment[] = []
  for (const batch of chunk([...ids], 40)) {
    if (signal.aborted) break
    const result = await db
      .from('contract_comments')
      .select()
      .eq('contract_id', contractId)
      .eq('visibility', 'public')
      .in('comment_id', batch)
      .abortSignal(signal)
    for (const row of result.data ?? []) {
      comments.push({ ...convertContractComment(row), id: row.comment_id })
    }
  }
  return currentNotes(data, comments)
}
