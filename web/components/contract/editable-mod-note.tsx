import { useState } from 'react'
import toast from 'react-hot-toast'
import { CheckIcon, XIcon, PencilIcon } from '@heroicons/react/solid'
import { IconButton } from '../buttons/button'
import { Input } from '../widgets/input'
import { Row } from '../layout/row'

type EditableModNoteProps = {
  reportId: number
  initialNote: string
  onSave: (reportId: number, newNote: string) => Promise<void>
}

export const EditableModNote = ({
  reportId,
  initialNote,
  onSave,
}: EditableModNoteProps) => {
  const [isEditing, setEditing] = useState(false)
  const [isSaving, setSaving] = useState(false)
  const [modNote, setModNote] = useState(initialNote)

  const edit = () => {
    setEditing(true)
  }

  const handleSave = async () => {
    if (isSaving) return
    setSaving(true)
    try {
      await onSave(reportId, modNote)
      setEditing(false)
    } catch (e) {
      console.error(e)
      toast.error("Couldn't save the note. Try again?")
    } finally {
      setSaving(false)
    }
  }

  const handleCancel = () => {
    setModNote(initialNote)
    setEditing(false)
  }

  return isEditing ? (
    <Row className=" items-center gap-2">
      <Input
        className="grow"
        type="text"
        aria-label="Moderator note"
        maxLength={200}
        value={modNote}
        onChange={(e) => setModNote(e.target.value || '')}
        readOnly={isSaving}
        autoFocus
      />
      <IconButton
        aria-label="Save moderator note"
        onClick={handleSave}
        className="p-1"
      >
        <CheckIcon className="h-4 w-4 text-teal-600" />
      </IconButton>
      <IconButton
        aria-label="Cancel editing moderator note"
        onClick={handleCancel}
        disabled={isSaving}
        className="p-1"
      >
        <XIcon className="text-scarlet-400 h-4 w-4" />
      </IconButton>
    </Row>
  ) : (
    <Row className="text-md items-center">
      <span>{modNote}</span>
      <button
        type="button"
        aria-label="Edit moderator note"
        onClick={edit}
        className="align-center hover:bg-ink-100 hover:text-ink-600 text-ink-500 ml-1 rounded p-1 transition-colors sm:group-hover:inline"
      >
        <PencilIcon className="h-4 w-4" />
      </button>
    </Row>
  )
}
