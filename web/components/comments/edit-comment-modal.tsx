import { Contract } from 'common/contract'
import { Comment } from 'common/comment'
import { useTextEditor } from 'web/components/widgets/editor'
import { MAX_COMMENT_LENGTH } from 'common/comment'
import { Col } from 'web/components/layout/col'
import { CommentInputTextArea } from 'web/components/comments/comment-input'
import { Modal } from 'web/components/layout/modal'
import { createContext, useContext, useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { User } from 'common/user'
import { safeLocalStorage } from 'web/lib/util/local'
import { api } from 'web/lib/api/api'
import { useAdminOrMod } from 'web/hooks/use-admin'
import { Title } from 'web/components/widgets/title'

type CommentEdit = Pick<Comment, 'content' | 'isModComment'>

export const EditCommentModal = (props: {
  comment: Comment
  onEdited: (edit: CommentEdit) => void
  contract: Contract
  open: boolean
  setOpen: (open: boolean) => void
  user: User
}) => {
  const key = `edit comment ${props.comment.id}`
  const { comment, user, contract, onEdited, open, setOpen } = props
  const onListEdited = useContext(CommentEditedContext)
  const [isSubmitting, setIsSubmitting] = useState(false)
  // Mods and admins can turn the "Mod comment" label on or off on their own
  // comments.
  const isAdminOrMod = useAdminOrMod()
  const canSetModComment = isAdminOrMod && comment.userId === user.id
  const wasModComment = !!comment.isModComment
  const [isModComment, setIsModComment] = useState(wasModComment)
  // Each time the box opens the toggle starts from the comment as it is, so
  // a change left unsaved last time isn't saved by a later edit.
  useEffect(() => {
    if (open) setIsModComment(wasModComment)
  }, [open, wasModComment])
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
    const modCommentChanged = canSetModComment && isModComment !== wasModComment

    try {
      await api('edit-comment', {
        commentId: comment.id,
        content: content,
        contractId: contract.id,
        // Sent only when it changes, so an ordinary edit stays as it was.
        isModComment: modCommentChanged ? isModComment : undefined,
      })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
      setIsSubmitting(false)
      return
    }

    const edit = {
      content,
      isModComment: modCommentChanged ? isModComment : comment.isModComment,
    }
    onEdited(edit)
    onListEdited?.(comment.id, edit)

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
          modComment={
            canSetModComment
              ? { on: isModComment, setOn: setIsModComment, editing: true }
              : undefined
          }
        />
      </Col>
    </Modal>
  )
}

// A list of comments can provide this to hear when one of them is edited
// here. Each comment keeps its own copy, so the list would not otherwise know.
export const CommentEditedContext = createContext<
  ((commentId: string, edit: CommentEdit) => void) | undefined
>(undefined)
