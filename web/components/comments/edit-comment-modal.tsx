import { Contract } from 'common/contract'
import { Comment } from 'common/comment'
import { useTextEditor } from 'web/components/widgets/editor'
import { MAX_COMMENT_LENGTH } from 'common/comment'
import { Col } from 'web/components/layout/col'
import { CommentInputTextArea } from 'web/components/comments/comment-input'
import { Modal } from 'web/components/layout/modal'
import { createContext, useContext, useEffect, useState } from 'react'
import { User } from 'common/user'
import { safeLocalStorage } from 'web/lib/util/local'
import { getApiUrl } from 'common/api/utils'
import { call } from 'web/lib/api/api'
import { Title } from 'web/components/widgets/title'
import { JSONContent } from '@tiptap/core'

export const EditCommentModal = (props: {
  comment: Comment
  setContent: (content: JSONContent) => void
  contract: Contract
  open: boolean
  setOpen: (open: boolean) => void
  user: User
}) => {
  const key = `edit comment ${props.comment.id}`
  const { comment, user, contract, setContent, open, setOpen } = props
  const onListEdited = useContext(CommentEditsContext)?.onEdited
  const [isSubmitting, setIsSubmitting] = useState(false)
  const editor = useTextEditor({
    key,
    size: 'sm',
    max: MAX_COMMENT_LENGTH,
    defaultValue: comment.content,
  })
  useEffect(() => {
    editor?.commands.focus('end')
  }, [editor])
  const submitComment = async () => {
    if (!editor || editor.isEmpty || isSubmitting) return
    setIsSubmitting(true)
    editor.commands.focus('end')
    // if last item is text, try to linkify it by adding and deleting a space
    if (editor.state.selection.empty) {
      editor.commands.insertContent(' ')
      const endPos = editor.state.selection.from
      editor.commands.deleteRange({ from: endPos - 1, to: endPos })
    }

    const content = editor.getJSON()

    await call(getApiUrl('edit-comment'), 'POST', {
      commentId: comment.id,
      content: content,
      contractId: contract.id,
    })

    setContent(content)
    onListEdited?.(comment.id, { content })

    setIsSubmitting(false)
    editor.commands.clearContent(true)
    // force clear save, because it can fail if editor unrenders
    safeLocalStorage?.removeItem(`text ${key}`)
    setOpen(false)
  }

  return (
    <Modal open={open} setOpen={setOpen}>
      <Col className={'bg-canvas-50 rounded-md p-4'}>
        <Title>Edit Comment</Title>
        <CommentInputTextArea
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          editor={editor}
          user={user}
          submit={submitComment}
          isSubmitting={isSubmitting}
        />
      </Col>
    </Modal>
  )
}

// What was saved for a comment from the page it is on: new wording, or the
// "Mod comment" label switched from the comment's menu.
export type CommentEdit = Partial<Pick<Comment, 'content' | 'isModComment'>>

// A list of comments can provide this to keep what was saved, by comment id.
// Each comment on the page holds its own copy, so without it the list, and
// any other copy of the same comment, would not know about the change.
export const CommentEditsContext = createContext<
  | {
      edits: { [commentId: string]: CommentEdit }
      onEdited: (commentId: string, edit: CommentEdit) => void
    }
  | undefined
>(undefined)
