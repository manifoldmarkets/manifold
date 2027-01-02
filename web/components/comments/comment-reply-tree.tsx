import clsx from 'clsx'
import { ReplyNode } from 'common/comment-tree'
import { ReactNode } from 'react'

// A thread's replies, each followed by its own replies, indented under it.
// `renderComment` draws one comment with the curve that joins it to the
// comment above; this draws the line that carries on to its next sibling.
export function CommentReplyTree<T extends { id: string }>(props: {
  nodes: ReplyNode<T>[]
  lineClassName: string
  isCollapsed: (commentId: string) => boolean
  renderComment: (node: ReplyNode<T>) => ReactNode
  // Shown under a comment's replies, at their indent.
  renderAfterReplies?: (comment: T) => ReactNode
}) {
  const { nodes, lineClassName, isCollapsed, renderAfterReplies } = props
  return (
    <>
      {nodes.map((node, i) => {
        const { comment, children } = node
        const showReplies = children.length > 0 && !isCollapsed(comment.id)
        const after = renderAfterReplies?.(comment)
        return (
          <div key={comment.id} className="relative pt-3">
            {i < nodes.length - 1 && (
              <div
                className={clsx(
                  'absolute bottom-0 left-4 top-0 w-0.5',
                  lineClassName
                )}
              />
            )}
            {props.renderComment(node)}
            {(showReplies || after) && (
              // Puts the replies' line under this comment's avatar.
              <div className="ml-7">
                {showReplies && (
                  <CommentReplyTree {...props} nodes={children} />
                )}
                {after}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}
