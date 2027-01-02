import { useCallback } from 'react'

import { LearnStep } from 'common/learn-steps'
import { starterTrophiesLaunched } from 'common/trophy-launch'
import { refreshUserTrophies } from './use-user-trophies'
import { api } from 'web/lib/api/api'
import { usePrivateUser } from './use-user'

// Also cover StrictMode remounts and the gap before the private user refresh.
const sent = new Set<string>()

export function useRecordLearnStep(step: LearnStep) {
  const account = usePrivateUser()
  return useCallback(() => {
    if (
      !starterTrophiesLaunched() ||
      !account ||
      account.learnSteps?.includes(step)
    )
      return
    const key = account.id + ':' + step
    if (sent.has(key)) return
    sent.add(key)
    void api('record-learn-step', { step })
      .then(() => refreshUserTrophies(account.id))
      .catch((error) => {
        sent.delete(key)
        console.error('Could not record learning progress', error)
      })
  }, [account, step])
}
