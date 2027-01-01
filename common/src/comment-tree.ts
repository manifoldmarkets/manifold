// Builds the reply tree under a thread's top-level comment. Every reply names
// that comment in `replyToCommentId`; a reply to a reply also names the one it
// answers in `parentReplyId`.

type TreeReply = {
  id: string
  parentReplyId?: string
  deleted?: boolean
}

export type ReplyNode<T> = {
  comment: T
  children: ReplyNode<T>[]
}

// Replies nested deeper than this are listed at this depth, so that long
// exchanges stay readable on narrow screens.
export const MAX_REPLY_DEPTH = 4

// `replies` are one thread's replies in the order siblings should be shown.
// Deleted replies are left out. A reply to one moves up to the nearest reply
// above it that is still there, or to the top of the thread.
export function buildReplyTree<T extends TreeReply>(
  replies: T[],
  maxDepth = MAX_REPLY_DEPTH
): ReplyNode<T>[] {
  const byId = new Map(replies.map((reply) => [reply.id, reply]))

  // The replies above `reply` that are still there, nearest first.
  const ancestorsOf = (reply: T) => {
    const ancestors: T[] = []
    const seen = new Set([reply.id])
    let id = reply.parentReplyId
    while (id && !seen.has(id)) {
      seen.add(id)
      const ancestor = byId.get(id)
      if (!ancestor) break
      if (!ancestor.deleted) ancestors.push(ancestor)
      id = ancestor.parentReplyId
    }
    // Ids that lead back round have no top, so the reply goes to the top.
    return id && seen.has(id) ? [] : ancestors
  }

  const shown = replies.filter((reply) => !reply.deleted)
  const nodes = new Map<string, ReplyNode<T>>(
    shown.map((comment) => [comment.id, { comment, children: [] }])
  )
  const topNodes: ReplyNode<T>[] = []
  for (const reply of shown) {
    const ancestors = ancestorsOf(reply)
    // A reply at depth d has d - 1 ancestors among the replies.
    const parent = ancestors[Math.max(0, ancestors.length - (maxDepth - 1))]
    const siblings = parent ? nodes.get(parent.id)!.children : topNodes
    siblings.push(nodes.get(reply.id)!)
  }
  return topNodes
}

export function countReplies<T>(node: ReplyNode<T>): number {
  return node.children.reduce((n, child) => n + 1 + countReplies(child), 0)
}
