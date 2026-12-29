import { PencilIcon } from '@heroicons/react/solid'
import { JSONContent } from '@tiptap/core'
import { MAX_DESCRIPTION_LENGTH } from 'common/contract'
import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { Button } from '../buttons/button'
import { JSONEmpty } from '../contract/contract-description'
import { Col } from '../layout/col'
import { Row } from '../layout/row'
import { Content, TextEditor, useTextEditor } from '../widgets/editor'
import { ModActionBadge, ModActionTag } from '../moderation/mod-action'

export const AboutEditor = (props: {
  initialContent?: JSONContent | string | undefined
  // If this rejects, the editor stays open with the text in it.
  onSave: (content: JSONContent) => Promise<unknown>
  editing: boolean
  setEditing: (editing: boolean) => void
  canEdit: boolean
  // Only editable because the user is a mod
  modAction?: boolean
}) => {
  const { initialContent, onSave, editing, setEditing, canEdit, modAction } =
    props
  const [content, setContent] = useState(initialContent)

  const isEmpty = !content || JSONEmpty(content)

  if (editing && canEdit) {
    return (
      <AboutTextEditor
        initialContent={content}
        onSave={async (newContent) => {
          await onSave(newContent)
          setContent(newContent)
          setEditing(false)
        }}
        onCancel={() => setEditing(false)}
        modAction={modAction}
      />
    )
  }

  return (
    <>
      {!isEmpty && (
        <Col className="bg-canvas-0 rounded-2xl p-4">
          <Content content={content} size="lg" />
        </Col>
      )}

      {canEdit && (
        <Button
          className="mt-4 gap-1"
          color={modAction ? 'purple' : undefined}
          onClick={() => setEditing(true)}
        >
          {modAction ? <ModActionBadge /> : <PencilIcon className="h-4 w-4" />}
          {isEmpty ? 'Add' : 'Edit'} description
        </Button>
      )}
    </>
  )
}

function AboutTextEditor(props: {
  initialContent: JSONContent | string | undefined
  onSave: (content: JSONContent) => Promise<void>
  onCancel: () => void
  modAction?: boolean
}) {
  const { initialContent, onSave, onCancel, modAction } = props
  const [isSaving, setIsSaving] = useState(false)

  const editor = useTextEditor({
    size: 'lg',
    max: MAX_DESCRIPTION_LENGTH,
    placeholder: `Background info, question inclusion criteria, moderation policy.\nBe thorough or don't write at all.`,
    defaultValue: initialContent,
    autofocus: true,
  })

  // The editor closes once it's saved, so text typed meanwhile would be lost.
  useEffect(() => {
    editor?.setEditable(!isSaving)
  }, [isSaving, editor])

  const save = async () => {
    if (!editor) return
    setIsSaving(true)
    try {
      await onSave(editor.getJSON())
    } catch (e) {
      console.error(e)
      toast.error("Couldn't save the description. Try again?")
      setIsSaving(false)
    }
  }

  return (
    <>
      <TextEditor editor={editor} className="border-none drop-shadow-md" />
      <Row className="mt-4 justify-end gap-2">
        {modAction && <ModActionTag className="mr-auto self-center" />}
        <Button onClick={onCancel} color="red" disabled={isSaving}>
          Cancel
        </Button>
        <Button onClick={save} loading={isSaving}>
          Save
        </Button>
      </Row>
    </>
  )
}
