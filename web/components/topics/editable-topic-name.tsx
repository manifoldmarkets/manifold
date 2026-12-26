import { CheckIcon, XIcon } from '@heroicons/react/solid'
import { useState } from 'react'
import toast from 'react-hot-toast'
import { IconButton } from '../buttons/button'
import { ExpandingInput } from '../widgets/expanding-input'
import { Linkify } from '../widgets/linkify'
import { Group, MAX_GROUP_NAME_LENGTH } from 'common/group'
import { APIError, updateGroup } from 'web/lib/api/api'
import { Row } from 'web/components/layout/row'

export const EditableTopicName = (props: {
  group: Group
  isEditing: boolean
  onFinishEditing: (changed: boolean) => void
}) => {
  const { group, isEditing, onFinishEditing } = props

  const [text, setText] = useState(group.name)

  const [isSaving, setIsSaving] = useState(false)

  const onSave = async (newText: string) => {
    if (isSaving) return
    if (newText.trim() === group.name) return onFinishEditing(false)
    setIsSaving(true)
    try {
      await updateGroup({ id: group.id, name: newText })
      onFinishEditing(true)
    } catch (e) {
      console.error(e)
      toast.error(e instanceof APIError ? e.message : "Couldn't save the name")
    } finally {
      setIsSaving(false)
    }
  }

  return isEditing ? (
    <Row className="text-ink-900 w-full items-center gap-2 text-2xl font-normal sm:text-3xl">
      <ExpandingInput
        className="grow"
        rows={1}
        maxLength={MAX_GROUP_NAME_LENGTH}
        value={text}
        onChange={(e) => setText(e.target.value || '')}
        autoFocus
        onFocus={(e) =>
          // Focus starts at end of text.
          e.target.setSelectionRange(text.length, text.length)
        }
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            onSave(text)
          }
        }}
      />
      <IconButton
        aria-label="Save topic name"
        onClick={() => onSave(text)}
        disabled={isSaving}
        size="xs"
      >
        <CheckIcon className="h-4 w-4 text-teal-600" />
      </IconButton>
      <IconButton
        aria-label="Cancel editing topic name"
        onClick={() => onFinishEditing(false)}
        size="xs"
      >
        <XIcon className="text-scarlet-600 h-4 w-4" />
      </IconButton>
    </Row>
  ) : (
    <span className="text-xl font-medium sm:text-2xl">
      <Linkify text={group.name} />
    </span>
  )
}
