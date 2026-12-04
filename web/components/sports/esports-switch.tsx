import { Field, Label } from '@headlessui/react'

import ShortToggle from 'web/components/widgets/short-toggle'
import { useIsClient } from 'web/hooks/use-is-client'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'
import { track } from 'web/lib/service/analytics'
import { ESPORTS_SPORT } from './esports-switch-state'
import { SportNavIcon } from './sport-nav-icon'

/**
 * Whether All sports shows esports: on until the visitor switches it off,
 * and remembered on this device. The third value is whether the saved choice
 * has been read yet.
 */
export function useShowEsports() {
  // Saved as "hidden", so a saved choice is there on the first render after
  // the page's first load: the saved-state hook's first read keeps a `true`
  // and takes a `false` for nothing saved.
  const [hidden, setHidden, ready] = usePersistentLocalState<boolean>(
    false,
    'sports-hide-esports'
  )
  const isClient = useIsClient()
  const set = (on: boolean) => {
    setHidden(!on)
    track('sports esports switch', { on })
  }
  return [!hidden, set, ready || isClient] as const
}

/** The Esports switch at the end of All sports' league row. */
export function EsportsSwitch(props: {
  on: boolean
  setOn: (on: boolean) => void
}) {
  const { on, setOn } = props
  return (
    <Field
      title={on ? 'Hide esports from All sports' : 'Show esports in All sports'}
      className="border-ink-200 text-ink-600 flex min-h-[40px] items-center gap-1.5 whitespace-nowrap border-l pl-2 text-xs font-medium sm:gap-2 sm:pl-3"
    >
      {/* Its text names the switch, and a click on it flips the switch too. */}
      <Label className="hover:text-ink-1000 flex cursor-pointer items-center gap-1.5">
        <SportNavIcon sport={ESPORTS_SPORT} />
        Esports
      </Label>
      <ShortToggle size="sm" on={on} setOn={setOn} />
    </Field>
  )
}
