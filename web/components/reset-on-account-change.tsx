import { clearAllAPIGetterCache } from 'client-common/hooks/use-api-getter'
import { clearPersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { Fragment, ReactNode, useEffect, useState } from 'react'

const resets = new Set<() => void>()

/** Drops what this page read and kept in memory for the account being left. */
export const forgetAccountData = () => {
  clearAllAPIGetterCache()
  clearPersistentInMemoryState()
  resets.forEach((reset) => reset())
}

/**
 * Mounts everything inside afresh when the page leaves an account, since
 * components hold on to what they've read too. Not on a first sign-in.
 */
export const ResetOnAccountChange = (props: { children: ReactNode }) => {
  const [accountsLeft, setAccountsLeft] = useState(0)
  useEffect(() => {
    const reset = () => setAccountsLeft((n) => n + 1)
    resets.add(reset)
    return () => {
      resets.delete(reset)
    }
  }, [])
  return <Fragment key={accountsLeft}>{props.children}</Fragment>
}
