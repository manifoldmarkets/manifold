import { SetStateAction, useRef } from 'react'
import { useApiSubscription } from './use-api-subscription'
import { useSafeLayoutEffect } from './use-safe-layout-effect'
import { Contract, isMultiCpmmMechanism } from 'common/contract'
import { Answer } from 'common/answer'
import { liveNow } from 'common/util/fresh-read'

/** What a live update set: top-level fields, fields of answers (with the
 * values set), or a new answer. onPatch gets it with when the update arrived
 * (liveNow). */
export type ContractPatch =
  | { fields: string[] }
  | {
      answers: {
        id: string
        fields: string[]
        values: Record<string, unknown>
      }[]
    }
  | { newAnswerId: string }

// An answer update as applied to the answer (null resolution fields unset).
const answerUpdate = (update: Partial<Answer>): Partial<Answer> => ({
  ...update,
  ...('resolution' in update
    ? { resolution: update.resolution ?? undefined }
    : {}),
  ...('resolutionTime' in update
    ? { resolutionTime: update.resolutionTime ?? undefined }
    : {}),
  ...('resolutionProbability' in update
    ? { resolutionProbability: update.resolutionProbability ?? undefined }
    : {}),
  ...('resolverId' in update
    ? { resolverId: update.resolverId ?? undefined }
    : {}),
})

export const useContractUpdates = <C extends Contract | Pick<Contract, 'id'>>(
  initial: C,
  setContract: (value: SetStateAction<C>) => void,
  onPatch?: (patch: ContractPatch, at: number) => void
) => {
  // The market shown, as committed (setContract targets its state from the
  // same commit): a broadcast for the market the view just left, heard
  // before its subscription moves, is dropped.
  const id = initial.id
  const shown = useRef(id)
  // Updates to answers the market shown doesn't have yet, each answer's
  // combined: its creation can be broadcast after them. Newer than the
  // answer as created, they're applied to it as it's added.
  const early = useRef(new Map<string, Partial<Answer>>())
  useSafeLayoutEffect(() => {
    if (shown.current !== id) early.current = new Map()
    shown.current = id
  }, [id])
  useApiSubscription({
    topics: [`contract/${initial.id}/new-answer`],
    enabled: 'mechanism' in initial && isMultiCpmmMechanism(initial.mechanism),
    onBroadcast: ({ data }) => {
      if (shown.current !== id) return
      const answer = data.answer as Answer
      // As it arrived: React may run the update later.
      const receivedAt = liveNow()
      setContract((contract) => {
        const answers = 'answers' in contract ? contract.answers : []
        // Already shown, e.g. from a page load: a late broadcast changes
        // nothing.
        if (answers.some((a) => a.id === answer.id)) return contract
        onPatch?.({ newAnswerId: answer.id }, receivedAt)
        const updated = { ...answer, ...early.current.get(answer.id) }
        return { ...contract, answers: [...answers, updated] }
      })
    },
  })

  useApiSubscription({
    topics: [`contract/${initial.id}/updated-answers`],
    enabled: 'mechanism' in initial && isMultiCpmmMechanism(initial.mechanism),
    onBroadcast: ({ data }) => {
      if (shown.current !== id) return
      const newAnswerUpdates = data.answers as (Partial<Answer> & {
        id: string
      })[]
      onPatch?.(
        {
          answers: newAnswerUpdates.map(({ id, ...update }) => ({
            id,
            fields: Object.keys(update),
            values: answerUpdate(update),
          })),
        },
        liveNow()
      )
      setContract((contract) => {
        const answers = 'answers' in contract ? contract.answers : []
        // Kept for an answer not shown yet (the same values if React runs
        // this twice).
        for (const update of newAnswerUpdates)
          if (!answers.some((answer) => answer.id === update.id))
            early.current.set(update.id, {
              ...early.current.get(update.id),
              ...answerUpdate(update),
            })
        return {
          ...contract,
          answers: answers.map((answer) => {
            const update = newAnswerUpdates.find(
              (newAnswer) => newAnswer.id === answer.id
            )
            if (!update) return answer
            return { ...answer, ...answerUpdate(update) }
          }),
        }
      })
    },
  })

  useApiSubscription({
    topics: [`contract/${initial.id}`],
    onBroadcast: ({ data }) => {
      if (shown.current !== id) return
      onPatch?.({ fields: Object.keys(data.contract as object) }, liveNow())
      setContract((contract) => {
        return { ...contract, ...(data.contract as C) }
      })
    },
  })
}
