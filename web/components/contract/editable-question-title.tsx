import { CheckIcon, XIcon, PencilIcon } from '@heroicons/react/solid'
import { Contract, MAX_QUESTION_LENGTH } from 'common/contract'
import { ReactNode, useState } from 'react'
import toast from 'react-hot-toast'
import { APIError, updateMarket } from 'web/lib/api/api'
import { IconButton } from '../buttons/button'
import { ExpandingInput } from '../widgets/expanding-input'
import { LoadingIndicator } from '../widgets/loading-indicator'
import clsx from 'clsx'
import { MOD_ACTION_TEXT_CLASS } from '../moderation/mod-action'

export const EditableQuestionTitle = (props: {
  contract: Contract
  canEdit?: boolean
  // Can only edit because the user is a mod or admin
  modAction?: boolean
  prefix?: ReactNode
}) => {
  const { contract, canEdit, modAction, prefix } = props

  const [isEditing, setEditing] = useState(false)
  const [text, setText] = useState(props.contract.question)
  const [isSaving, setIsSaving] = useState(false)
  const canSave = !isSaving && text.trim().length > 0

  const edit = () => {
    setEditing(true)
    setText(contract.question)
  }

  const onSave = async () => {
    if (!canSave) return
    setIsSaving(true)
    try {
      await updateMarket({ contractId: contract.id, question: text })
      setEditing(false)
    } catch (e) {
      console.error(e)
      toast.error(
        e instanceof APIError
          ? e.message
          : 'Failed to save question. Try again?'
      )
    } finally {
      setIsSaving(false)
    }
  }

  return isEditing ? (
    <div className="flex items-center gap-2">
      {prefix}
      <ExpandingInput
        className="grow"
        rows={1}
        maxLength={MAX_QUESTION_LENGTH}
        value={text}
        readOnly={isSaving}
        onChange={(e) => setText(e.target.value || '')}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus
        onFocus={(e) =>
          // Focus starts at end of text.
          e.target.setSelectionRange(text.length, text.length)
        }
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            onSave()
          }
        }}
      />
      <IconButton
        aria-label="Save question"
        onClick={onSave}
        disabled={!canSave}
        size="xs"
      >
        {isSaving ? (
          <LoadingIndicator size="sm" />
        ) : (
          <CheckIcon
            className={clsx(
              'h-4 w-4',
              canSave ? 'text-teal-600' : 'text-ink-300'
            )}
          />
        )}
      </IconButton>
      <IconButton
        aria-label="Cancel editing question"
        onClick={() => setEditing(false)}
        disabled={isSaving}
        size="xs"
      >
        <XIcon className="text-scarlet-400 h-4 w-4" />
      </IconButton>
    </div>
  ) : (
    <div className="group text-xl font-medium sm:text-2xl">
      {prefix && (
        <span className="mr-2 inline-flex align-baseline">{prefix}</span>
      )}
      <h1 className="inline">{contract.question}</h1>
      {canEdit && (
        <button
          type="button"
          aria-label="Edit question"
          onClick={edit}
          className={clsx(
            'align-center hover:bg-ink-100 ml-1 rounded p-1 transition-colors lg:hidden lg:group-hover:inline lg:[@media(hover:none)]:inline',
            modAction
              ? MOD_ACTION_TEXT_CLASS
              : 'hover:text-ink-600 text-ink-500'
          )}
        >
          <PencilIcon className="h-4 w-4 sm:h-5 sm:w-5" />
        </button>
      )}
    </div>
  )
}
