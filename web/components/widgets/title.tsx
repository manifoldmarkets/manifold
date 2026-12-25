import clsx from 'clsx'
import { ReactNode } from 'react'

export function Title(props: {
  className?: string
  children?: ReactNode
  // h2 for a section of a page that has its own h1.
  as?: 'h1' | 'h2'
}) {
  const { className, children, as: Heading = 'h1' } = props
  return (
    <Heading
      className={clsx(
        'text-primary-700 mb-4 inline-block text-2xl font-normal sm:mb-6 sm:text-3xl',
        className
      )}
    >
      {children}
    </Heading>
  )
}
