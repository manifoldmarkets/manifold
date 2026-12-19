import { createContext, useContext } from 'react'
import { HistoryPoint } from 'common/chart'

export const ConditionOverlayContext = createContext<{
  points?: HistoryPoint[]
  resolution?: { time: number; label: string }
}>({})

export const useConditionOverlay = () =>
  useContext(ConditionOverlayContext).points
export const useConditionOverlayResolution = () =>
  useContext(ConditionOverlayContext).resolution
