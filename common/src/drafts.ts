import { add_answers_mode, PollType, Visibility } from './contract'
import { JSONContent } from '@tiptap/core'
import { Group } from './group'
import { CreateableOutcomeType } from './contract'
import { MarketLinkRelation } from './market-links'

export type MarketDraft = {
  id: number
  data: {
    question: string
    description?: JSONContent
    outcomeType: CreateableOutcomeType
    answers: string[]
    // Drafts saved before these were stored don't have them.
    shouldAnswersSumToOne?: boolean
    addAnswersMode?: add_answers_mode
    answerProbs?: number[]
    probability?: number
    min?: number
    max?: number
    minString?: string
    maxString?: string
    unit?: string
    includeSeeResults?: boolean
    pollType?: PollType
    maxSelections?: number
    liquidityTier?: number
    closeDate?: string
    closeHoursMinutes?: string
    neverCloses?: boolean
    hasManuallyEditedCloseDate?: boolean
    inheritedCloseTimeFrom?: string
    linkedToContractId?: string
    linkRelation?: MarketLinkRelation
    visibility: Visibility
    selectedGroups: Group[]
    savedAt: number
  }
  createdAt: string
}
