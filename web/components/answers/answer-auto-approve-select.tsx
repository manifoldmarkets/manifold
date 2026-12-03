import clsx from 'clsx'

import {
  ANSWER_AUTO_APPROVE_OPTIONS,
  formatAnswerAutoApproveWait,
} from 'common/pending-answer'

// How long answers held for a creator's approval wait before they're approved
// anyway, for a creator who doesn't get to them: one of a few waits, or never.
export function AnswerAutoApproveSelect(props: {
  // Unset: never. Also null, as an updated contract arrives over the websocket.
  value: number | null | undefined
  onChange: (ms: number | undefined) => void
  disabled?: boolean
  className?: string
}) {
  const { value, onChange, disabled, className } = props
  // A wait set through the API needn't be one of the options.
  const isCustom =
    !!value && !ANSWER_AUTO_APPROVE_OPTIONS.some((o) => o.ms === value)

  return (
    <select
      aria-label="Approve new answers automatically"
      className={clsx(
        'bg-canvas-0 text-ink-1000 border-ink-300 focus:border-primary-500 focus:ring-primary-500 h-8 cursor-pointer rounded-md border py-0 pl-2 pr-8 text-sm focus:outline-none',
        className
      )}
      disabled={disabled}
      value={value ?? ''}
      onChange={(e) =>
        onChange(e.target.value ? Number(e.target.value) : undefined)
      }
    >
      <option value="">Never auto-approve</option>
      {ANSWER_AUTO_APPROVE_OPTIONS.map(({ label, ms }) => (
        <option key={ms} value={ms}>
          Auto-approve after {label}
        </option>
      ))}
      {isCustom && (
        <option value={value}>
          Auto-approve after {formatAnswerAutoApproveWait(value)}
        </option>
      )}
    </select>
  )
}
