import { createContext, useContext } from 'react'
import { HistoryPoint } from 'common/chart'

export const ConditionOverlayContext = createContext<
  HistoryPoint[] | undefined
>(undefined)
export const useConditionOverlay = () => useContext(ConditionOverlayContext)
