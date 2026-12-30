import clsx from 'clsx'
import { ReactNode } from 'react'

import { Modal } from 'web/components/layout/modal'

export function WelcomeFrame({
  open,
  onClose,
  label,
  guide,
  disabled,
  children,
}: {
  open: boolean
  onClose?: () => void
  label: string
  guide: boolean
  disabled?: boolean
  children: ReactNode
}) {
  return (
    <Modal
      className={
        guide
          ? '[&>button]:right-1 [&>button]:top-1 [&>button]:h-11 [&>button]:w-11 [&>button]:p-2.5'
          : undefined
      }
      open={open}
      setOpen={onClose}
      adaptToKeyboard
      closeButtonPosition="inside"
      ariaLabel={label}
    >
      <fieldset
        disabled={disabled}
        className={clsx(
          'bg-canvas-0 text-ink-1000 flex max-h-[calc(var(--modal-viewport-height,100dvh)-var(--modal-top-spacing))] min-w-0 flex-col gap-4 p-4 sm:p-6',
          guide
            ? 'rounded-t-2xl pb-[max(1rem,env(safe-area-inset-bottom))] shadow-xl sm:rounded-2xl'
            : 'rounded-md'
        )}
      >
        {children}
      </fieldset>
    </Modal>
  )
}
