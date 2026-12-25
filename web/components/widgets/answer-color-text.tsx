import clsx from 'clsx'
import { CSSProperties, ReactNode } from 'react'
import { pageTextColors } from 'common/sports-team-colors'

/**
 * Text in an answer's own colour, such as a team's, darkened in light mode or
 * lightened in dark mode if it would be hard to read there. Set as variables
 * so the theme class picks the colour, before any script runs.
 */
export function AnswerColorText(props: {
  /** #rrggbb */
  color: string
  className?: string
  children: ReactNode
}) {
  const { color, className, children } = props
  const { light, dark } = pageTextColors(color)
  return (
    <span
      className={clsx(
        'text-[color:var(--text-light)] dark:text-[color:var(--text-dark)]',
        className
      )}
      style={{ '--text-light': light, '--text-dark': dark } as CSSProperties}
    >
      {children}
    </span>
  )
}
