import { XIcon, ArrowRightIcon } from '@heroicons/react/outline'
import Link from 'next/link'
import { useEffect, useState } from 'react'

import { getDisplayProbability } from 'common/calculate'
import { Contract, contractPath } from 'common/contract'
import { ENV } from 'common/envs/constants'
import {
  FIRST_WEEK_SAMPLE,
  FirstWeekMode,
  firstWeekMode,
  firstWeekPurchase,
} from 'common/first-week'
import {
  FIRST_WEEK_RECAP_ENABLED,
  SECOND_QUESTION_ENABLED,
} from 'common/onboarding'
import type { User } from 'common/user'
import { formatPercent } from 'common/util/format'
import { pickFirstBetMarkets } from 'common/welcome-flow'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'
import { usePrivateUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { isContractBlocked } from 'web/lib/firebase/users'
import { track } from 'web/lib/service/analytics'

export function FirstWeek({ user }: { user: User }) {
  const mode = firstWeekMode(user, Date.now())
  if (
    !mode ||
    !(mode === 'related' ? SECOND_QUESTION_ENABLED : FIRST_WEEK_RECAP_ENABLED)
  )
    return null
  return <FirstWeekPrompt key={user.id + mode} user={user} mode={mode} />
}

type Suggestion = { source: Contract; candidates: Contract[]; after: number }

async function loadSuggestion(userId: string, mode: FirstWeekMode) {
  const bets = await api('bets', {
    userId,
    order: 'asc',
    limit: FIRST_WEEK_SAMPLE,
    filterRedemptions: true,
    excludeApi: true,
  })
  const first = firstWeekPurchase(bets, userId, mode)
  if (!first) return
  const [source] = await api('markets-by-ids', { ids: [first.contractId] })
  if (
    !source ||
    source.id !== first.contractId ||
    source.deleted ||
    source.visibility !== 'public' ||
    source.token !== 'MANA'
  )
    return
  const candidates =
    mode === 'related'
      ? (
          await api('get-related-markets-by-group', {
            contractId: source.id,
            limit: 12,
            offset: 0,
          })
        ).groupContracts
      : []
  return { source, candidates, after: first.probAfter }
}

function FirstWeekPrompt({ user, mode }: { user: User; mode: FirstWeekMode }) {
  const privateUser = usePrivateUser()
  const [dismissed, dismiss, ready] = usePersistentLocalState(
    false,
    'first-week-' + user.id + '-' + mode
  )
  const [suggestion, setSuggestion] = useState<Suggestion>()
  const enabled = ready && !dismissed && privateUser?.id === user.id
  useEffect(() => {
    if (!enabled) return
    let active = true
    setSuggestion(undefined)
    void loadSuggestion(user.id, mode)
      .then((s) => {
        if (active) setSuggestion(s)
      })
      .catch(console.error)
    return () => {
      active = false
    }
  }, [user.id, user.lastBetTime, mode, enabled])
  if (
    !enabled ||
    !suggestion ||
    isContractBlocked(privateUser, suggestion.source)
  )
    return null
  const { source, candidates, after } = suggestion
  const market =
    mode === 'recap'
      ? source
      : pickFirstBetMarkets(
          candidates.filter(
            (c) => c.id !== source.id && !isContractBlocked(privateUser, c)
          ),
          Date.now(),
          1,
          ENV === 'PROD' ? 10 : 1
        )[0]
  if (!market) return null
  return (
    <FirstWeekCard
      mode={mode}
      market={market}
      after={after}
      onDismiss={() => dismiss(true)}
    />
  )
}

function recap(market: Contract, after: number) {
  if (market.resolution === 'CANCEL') return 'Market cancelled'
  if (market.isResolved) {
    if (
      market.outcomeType === 'BINARY' &&
      (market.resolution === 'YES' || market.resolution === 'NO')
    )
      return 'Resolved ' + (market.resolution === 'YES' ? 'Yes' : 'No')
    return 'View the result'
  }
  if (market.closeTime && market.closeTime <= Date.now())
    return 'Closed · awaiting a result'
  if (market.outcomeType === 'BINARY') {
    const current = getDisplayProbability(market)
    if ([after, current].every((p) => Number.isFinite(p) && p >= 0 && p <= 1))
      return (
        'Chance after your trade ' +
        formatPercent(after) +
        ' → now ' +
        formatPercent(current)
      )
  }
  return 'See what’s changed'
}

export function FirstWeekCard({
  mode,
  market,
  after,
  onDismiss,
}: {
  mode: FirstWeekMode
  market: Contract
  after: number
  onDismiss: () => void
}) {
  const related = mode === 'related'
  useEffect(() => {
    track('first week card shown', { mode, contractId: market.id })
  }, [mode, market.id])
  return (
    <aside className="bg-primary-500/5 border-primary-500/20 mx-3 my-2 flex items-start rounded-xl border lg:mx-0">
      <Link
        href={contractPath(market)}
        className="min-w-0 flex-1 p-3 pr-1 text-sm"
        onClick={() => {
          track('first week card opened', { mode, contractId: market.id })
          onDismiss()
        }}
      >
        <div className="text-primary-600 dark:text-primary-400 text-xs font-semibold">
          {related
            ? 'Another question on this topic'
            : 'An update on your prediction'}
        </div>
        <p className="text-ink-1000 my-1 line-clamp-2 break-words font-medium">
          {market.question}
        </p>
        <span className="text-ink-700 inline-flex items-center gap-1">
          {related ? 'Explore question' : recap(market, after)}
          <ArrowRightIcon className="h-4 w-4 shrink-0" />
        </span>
      </Link>
      <button
        type="button"
        aria-label="Dismiss suggestion"
        className="text-ink-600 hover:text-ink-1000 p-3"
        onClick={() => {
          track('first week card dismissed', { mode, contractId: market.id })
          onDismiss()
        }}
      >
        <XIcon className="h-5 w-5" />
      </button>
    </aside>
  )
}
