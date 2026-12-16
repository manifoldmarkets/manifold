import { useCallback } from 'react'

import { LearnStep, LEARN_STEPS_ENABLED } from 'common/learn-steps'
import { api } from 'web/lib/api/api'
import { usePrivateUser } from './use-user'

// Also cover StrictMode remounts and the gap before the private user refresh.
const sent = new Set<string>()

export function useRecordLearnStep(step: LearnStep) {
  const account = usePrivateUser()
  return useCallback(() => {
    if (!LEARN_STEPS_ENABLED || !account || account.learnSteps?.includes(step))
      return
    const key = account.id + ':' + step
    if (sent.has(key)) return
    sent.add(key)
    void api('record-learn-step', { step }).catch((error) => {
      sent.delete(key)
      console.error('Could not record learning progress', error)
    })
  }, [account, step])
}
