import { jobAlertTextParts } from 'common/job-alerts'

export function JobAlertText(props: {
  title?: string
  text: string
  formatted?: boolean
}) {
  const { title, text, formatted } = props
  return (
    <span className="whitespace-pre-wrap break-words">
      {title && (
        <>
          <b>{title}</b>
          {/[.!?:]$/.test(title.trim()) ? ' ' : ': '}
        </>
      )}
      {!formatted
        ? text
        : jobAlertTextParts(text).map(({ text, bold }, i) =>
            bold ? <strong key={i}>{text}</strong> : text
          )}
    </span>
  )
}
