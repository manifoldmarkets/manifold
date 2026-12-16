import clsx from 'clsx'
import { keyBy } from 'lodash'
import { type ComponentProps, useEffect, useState } from 'react'

import { getDisplayProbability } from 'common/calculate'
import type { BinaryContract } from 'common/contract'
import { ENV } from 'common/envs/constants'
import { WELCOME_V3_ENABLED } from 'common/onboarding'
import { WELCOME_FLOW_TOPICS } from 'common/topics'
import type { User } from 'common/user'
import { formatMoney, formatPercent } from 'common/util/format'
import { introductoryMarkets, pickFirstBetMarkets } from 'common/welcome-flow'
import { BuyPanel } from 'web/components/bet/bet-panel'
import { MarketRowSkeleton } from 'web/components/browse-v2/market-card'
import { useLiveContract } from 'web/hooks/use-contract'
import { api, followTopic, followUser } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import { GuideBack, GuideHeader } from './welcome-guide'

const topics = keyBy(WELCOME_FLOW_TOPICS, 'name')
const chipNames = [
  'Popular',
  'Politics',
  'Sports',
  'AI',
  'Technology',
  'Science',
  'Culture',
  'Crypto',
  'Finance',
  'Gaming',
  'Movies & TV',
  'Music',
]
const topicAccounts: Partial<Record<string, string>> = {
  Politics: 'vuI5upWB8yU00rP7yxj95J2zd952',
  AI: '8lZo8X5lewh4hnCoreI7iSc0GxK2',
}
const location = 'onboarding first bet'
type Outcome = 'YES' | 'NO'

export async function loadWelcomeMarkets(topic: string) {
  const groupId = topics[topic]?.groupId
  const contracts = await api('search-markets-full', {
    term: '',
    filter: 'open',
    sort: 'score',
    contractType: 'BINARY',
    token: 'MANA',
    limit: WELCOME_V3_ENABLED && ENV === 'DEV' ? 48 : 24,
    ...(groupId && { gids: groupId }),
  })
  const minimum = ENV === 'PROD' ? 10 : 1
  return WELCOME_V3_ENABLED
    ? introductoryMarkets(contracts, Date.now(), minimum)
    : pickFirstBetMarkets(contracts, Date.now(), 3, minimum)
}

export default function WelcomeFirstBet({
  user,
  navigation,
  replay,
  marketsByTopic,
  saveMarkets,
  followedTopics,
  finish,
}: {
  user?: User
  replay?: boolean
  navigation?: { onBack: () => void; onSkip: () => void }
  marketsByTopic: Partial<Record<string, BinaryContract[]>>
  saveMarkets: (topic: string, markets: BinaryContract[]) => void
  followedTopics: Set<string>
  finish: (outcome: 'bet' | 'no-markets') => Promise<void>
}) {
  const [topic, setTopic] = useState('Popular')
  const [ticket, setTicket] = useState<{
    contractId: string
    outcome: Outcome
  }>()
  const markets = marketsByTopic[topic]

  useEffect(() => {
    if (markets) return
    let active = true
    loadWelcomeMarkets(topic)
      .then((picks) => {
        if (!active) return
        if (picks.length === 0 && topic === 'Popular') {
          void finish('no-markets')
        } else saveMarkets(topic, picks)
      })
      .catch((error) => {
        if (!active) return
        console.error('Could not load onboarding markets', error)
        void finish('no-markets')
      })
    return () => {
      active = false
    }
  }, [topic, markets, finish, saveMarkets])

  const selectTopic = (name: string) => {
    if (name === topic) return
    setTicket(undefined)
    setTopic(name)
    track('onboarding select topic', { name })
    const groupId = topics[name]?.groupId
    if (!groupId || followedTopics.has(groupId)) return
    followedTopics.add(groupId)
    void followTopic({ groupId }).catch(console.error)
    const account = topicAccounts[name]
    if (account) void followUser(account).catch(console.error)
  }

  const openTicket = (contract: BinaryContract, outcome: Outcome) => {
    if (!replay)
      track('bet intent', {
        location,
        outcome,
        token: contract.token,
        contractId: contract.id,
        signedOut: !user,
      })
    setTicket({ contractId: contract.id, outcome })
  }

  const choosingAmount = WELCOME_V3_ENABLED ? ticket : undefined
  const questions = choosingAmount
    ? markets?.filter((c) => c.id === choosingAmount.contractId)
    : markets
  return (
    <>
      {navigation && (
        <GuideHeader
          title={choosingAmount ? 'Review your prediction' : 'Live markets'}
          onSkip={navigation.onSkip}
        />
      )}
      {choosingAmount ? (
        navigation ? null : (
          <button
            type="button"
            className="text-primary-700 min-h-10 self-start pr-8 text-sm font-semibold hover:underline"
            onClick={() => setTicket(undefined)}
          >
            ← Other questions
          </button>
        )
      ) : (
        <div className="motion-safe:animate-slide-up-and-fade shrink-0 space-y-2">
          <h2 className="pr-5 text-2xl font-semibold">
            Make your first prediction
          </h2>
          <p className="text-ink-700 text-sm">
            {WELCOME_V3_ENABLED ? (
              <>Pick a side to check the payout before you buy.</>
            ) : (
              <>
                You have {formatMoney(user?.balance ?? 0)} to start. Pick Yes or
                No and win mana if you're right. The percentage is the crowd's
                current forecast.
              </>
            )}
          </p>
        </div>
      )}
      {!WELCOME_V3_ENABLED && (
        <div
          role="group"
          aria-label="Market topics"
          className="scrollbar-hide flex shrink-0 gap-2 overflow-x-auto pb-1"
        >
          {chipNames.map((name) => (
            <button
              key={name}
              type="button"
              aria-pressed={topic === name}
              onClick={() => selectTopic(name)}
              className={clsx(
                'shrink-0 rounded-full px-3 py-1.5 text-sm font-medium',
                topic === name
                  ? 'bg-primary-600 text-white'
                  : 'bg-canvas-100 text-ink-700 hover:bg-canvas-200'
              )}
            >
              {name}
            </button>
          ))}
        </div>
      )}
      <div
        className="divide-ink-200 min-h-0 divide-y overflow-y-auto overscroll-contain"
        key={choosingAmount?.contractId ?? 'questions'}
        aria-busy={questions === undefined}
      >
        {questions === undefined ? (
          <>
            <MarketRowSkeleton />
            <MarketRowSkeleton />
            <MarketRowSkeleton />
          </>
        ) : questions.length === 0 ? (
          <p className="text-ink-600 py-3 text-sm" role="status">
            Nothing open here right now
          </p>
        ) : (
          questions.map((contract) => (
            <div key={contract.id} className="space-y-2 py-3">
              <div
                className={clsx(
                  'flex items-center gap-2',
                  WELCOME_V3_ENABLED && 'flex-wrap'
                )}
              >
                <span
                  className={clsx(
                    'min-w-0 flex-1 font-medium',
                    WELCOME_V3_ENABLED
                      ? 'basis-3/4 break-words leading-snug'
                      : 'line-clamp-2 text-sm'
                  )}
                >
                  {contract.question}
                </span>
                <span className="text-ink-700 text-sm font-semibold tabular-nums">
                  {formatPercent(getDisplayProbability(contract))}
                </span>
                {/* The open ticket has its own live Yes/No selector. */}
                {ticket?.contractId !== contract.id &&
                  (['YES', 'NO'] as const).map((outcome) => (
                    <button
                      key={outcome}
                      type="button"
                      className={clsx(
                        'hover:text-ink-0 rounded-md px-2.5 py-1.5 text-sm font-semibold transition-colors',
                        WELCOME_V3_ENABLED && 'min-h-[44px] grow basis-[45%]',
                        outcome === 'YES'
                          ? 'bg-teal-600/10 text-teal-700 hover:bg-teal-700'
                          : 'bg-scarlet-500/10 text-scarlet-700 hover:bg-scarlet-700'
                      )}
                      aria-label={`Predict ${outcome} on ${contract.question}`}
                      onClick={() => openTicket(contract, outcome)}
                    >
                      {outcome === 'YES' ? 'Yes' : 'No'}
                    </button>
                  ))}
              </div>
              {ticket?.contractId === contract.id && (
                // The ticket pulls itself out by -mx-2 below sm; pad it back
                // so the list doesn't scroll sideways.
                <div
                  className={clsx(
                    'px-2 sm:px-0',
                    WELCOME_V3_ENABLED &&
                      'motion-safe:animate-slide-up-and-fade'
                  )}
                >
                  <LiveBuyPanel
                    contract={contract}
                    inModal
                    compact
                    initialOutcome={ticket.outcome}
                    location={location}
                    onBetPlaced={(bet) => {
                      if (!replay)
                        track('onboarding first bet placed', {
                          contractId: contract.id,
                          topic,
                          amount: bet.amount,
                        })
                      void finish('bet')
                    }}
                  />
                </div>
              )}
            </div>
          ))
        )}
      </div>
      {navigation && (
        <div className="border-ink-100 flex shrink-0 border-t pt-1">
          <GuideBack
            onBack={
              choosingAmount ? () => setTicket(undefined) : navigation.onBack
            }
          />
        </div>
      )}
    </>
  )
}

function LiveBuyPanel({ contract, ...props }: ComponentProps<typeof BuyPanel>) {
  const liveContract = useLiveContract(contract)
  return <BuyPanel contract={liveContract} {...props} />
}
