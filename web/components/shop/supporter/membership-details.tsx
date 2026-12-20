import { ChevronDownIcon } from '@heroicons/react/solid'
import type { ReactNode } from 'react'

export function MembershipDetails(props: {
  title: string
  icon: ReactNode
  onToggle?: (open: boolean) => void
  children: ReactNode
}) {
  const { title, icon, onToggle, children } = props
  return (
    <details
      className="group text-sm"
      onToggle={(event) => onToggle?.(event.currentTarget.open)}
    >
      <summary className="hover:bg-canvas-50 flex cursor-pointer list-none items-center gap-2 px-4 py-3 font-medium [&::-webkit-details-marker]:hidden">
        {icon}
        {title}
        <ChevronDownIcon className="text-ink-500 ml-auto h-5 w-5 transition-transform group-open:rotate-180" />
      </summary>
      <div className="text-ink-700 space-y-3 px-4 pb-4">{children}</div>
    </details>
  )
}
