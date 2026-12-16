import { sum } from 'lodash'
import { useEffect, useState } from 'react'

import {
  DAILY_TOPIC_QUEST_ENABLED,
  getPacificDayPeriod,
  QUEST_DETAILS,
  SCORED_QUEST_TYPES,
} from 'common/quest'
import { getQuestScores } from 'common/supabase/set-scores'
import { User } from 'common/user'
import { filterDefined } from 'common/util/array'
import { hasCompletedStreakToday } from 'web/components/profile/betting-streak-modal'
import { api } from 'web/lib/api/api'
import { db } from 'web/lib/supabase/db'

export const useQuestStatus = (user: User, open: boolean) => {
  const [status, setStatus] =
    useState<Awaited<ReturnType<typeof getQuestCompletionStatus>>>()
  useEffect(() => {
    if (!open) return
    let generation = 0
    let timer: ReturnType<typeof setTimeout>
    const reload = () => {
      const request = ++generation
      clearTimeout(timer)
      // Account-specific reads must not reuse a previous day's cached result.
      void getQuestCompletionStatus(user)
        .then((next) => {
          if (request !== generation) return
          setStatus(next)
          const end = next.topic?.periodEnd ?? getPacificDayPeriod().periodEnd
          timer = setTimeout(reload, Math.max(1000, end - Date.now() + 100))
        })
        .catch(console.error)
    }
    reload()
    window.addEventListener('focus', reload)
    return () => {
      generation++
      clearTimeout(timer)
      window.removeEventListener('focus', reload)
    }
  }, [open, user.id, user.lastBetTime])
  return status?.userId === user.id ? status : undefined
}

const getQuestCompletionStatus = async (user: User) => {
  const questTypes = SCORED_QUEST_TYPES
  const questToCompletionStatus = Object.fromEntries(
    questTypes.map((t) => [t, { requiredCount: 0, currentCount: 0 }])
  )
  const keys = questTypes.map((questType) => QUEST_DETAILS[questType].scoreId)
  const [scores, topic] = await Promise.all([
    getQuestScores(user.id, keys, db),
    DAILY_TOPIC_QUEST_ENABLED
      ? api('get-daily-topic-quest', {})
          .then((result) => result.topic)
          .catch(() => null)
      : null,
  ])

  questTypes.forEach((questType) => {
    const questData = QUEST_DETAILS[questType]
    if (questType === 'BETTING_STREAK')
      questToCompletionStatus[questType] = {
        requiredCount: questData.requiredCount,
        currentCount: hasCompletedStreakToday(user) ? 1 : 0,
      }
    else
      questToCompletionStatus[questType] = {
        requiredCount: questData.requiredCount,
        currentCount: scores[questData.scoreId].score,
      }
  })

  if (topic) {
    const { requiredCount } = QUEST_DETAILS.DAILY_TOPIC
    questToCompletionStatus.DAILY_TOPIC = {
      requiredCount,
      currentCount: topic.complete ? requiredCount : 0,
    }
  }

  const totalQuestsCompleted = sum(
    Object.values(questToCompletionStatus).map((v) =>
      v.currentCount >= v.requiredCount ? 1 : 0
    )
  )
  const incompleteQuestTypes = filterDefined(
    Object.entries(questToCompletionStatus).map(([k, v]) =>
      v.currentCount < v.requiredCount ? k : null
    )
  )

  const totalQuests = Object.keys(questToCompletionStatus).length
  const allQuestsComplete = totalQuestsCompleted === totalQuests

  return {
    userId: user.id,
    topic,
    questToCompletionStatus,
    totalQuestsCompleted,
    totalQuests,
    allQuestsComplete,
    incompleteQuestTypes,
  }
}
