import { observeChartChange } from './chart-annotation-updates'
import { useState, useEffect } from 'react'
import { PointerMode } from 'web/components/charts/helpers'
import { useUser } from 'web/hooks/use-user'
import { Contract } from 'common/contract'
import { isAdminId, isModId } from 'common/envs/constants'
import { ChartAnnotation } from 'common/supabase/chart-annotations'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { sortBy } from 'lodash'

// The writer also receives the HTTP result. Apply it immediately even if
// their socket is reconnecting, and de-duplicate the broadcast by id.
type Change = Pick<ChartAnnotation, 'id' | 'contract_id'> & {
  annotation?: ChartAnnotation
}
const listeners = new Set<(change: Change) => void>()
export function notifyChartChange(change: Change) {
  listeners.forEach((listener) => listener(change))
}

export const useAnnotateChartTools = (
  contract: Contract,
  initialChartAnnotations: ChartAnnotation[]
) => {
  const [pointerMode, setPointerMode] = useState<PointerMode>('zoom')
  const [hoveredAnnotation, setHoveredAnnotation] = useState<number | null>(
    null
  )
  const user = useUser()
  const [chartAnnotations, setChartAnnotations] = useState<ChartAnnotation[]>(
    initialChartAnnotations
  )

  const updateHoveredAnnotation = async (hoveredAnnotation: number | null) => {
    if (pointerMode === 'annotate') return

    if (hoveredAnnotation !== null) {
      setPointerMode('examine')
    } else {
      setPointerMode('zoom')
    }
    setHoveredAnnotation(hoveredAnnotation)
  }

  useEffect(() => {
    if (pointerMode === 'annotate') setPointerMode('zoom')
  }, [chartAnnotations.length])

  const apply = ({ id, contract_id, annotation }: Change) => {
    if (contract_id !== contract.id) return
    observeChartChange(id)
    setChartAnnotations((prev) => {
      const rest = prev.filter((note) => note.id !== id)
      return annotation
        ? sortBy([...rest, annotation], (c) => c.event_time)
        : rest
    })
  }
  useEffect(() => {
    listeners.add(apply)
    return () => {
      listeners.delete(apply)
    }
  }, [contract.id])

  useApiSubscription({
    topics: [
      `contract/${contract.id}/chart-annotation`,
      `contract/${contract.id}/chart-annotation-change`,
    ],
    onBroadcast: (msg) => {
      if (typeof msg.data.deletedId === 'number') {
        apply({ id: msg.data.deletedId, contract_id: contract.id })
        return
      }
      const annotation = msg.data.annotation as ChartAnnotation | undefined
      if (!annotation) return
      apply({
        id: annotation.id,
        contract_id: annotation.contract_id,
        annotation,
      })
    },
  })

  const enableAdd =
    user &&
    (user.id === contract.creatorId || isModId(user.id) || isAdminId(user.id))
  // Can only annotate because the user is a mod or admin
  const addIsModAction = !!enableAdd && user?.id !== contract.creatorId

  return {
    pointerMode,
    setPointerMode,
    hoveredAnnotation,
    setHoveredAnnotation: updateHoveredAnnotation,
    chartAnnotations,
    enableAdd,
    addIsModAction,
  }
}
