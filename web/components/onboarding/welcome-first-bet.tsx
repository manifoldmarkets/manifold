import clsx from 'clsx'
import { keyBy } from 'lodash'
import { useEffect, useState } from 'react'

import { formatTimeShort, fromNow } from 'client-common/lib/time'
import { getDisplayProbability } from 'common/calculate'
import { getVersusAnswers } from 'common/versus'
import {
  visibleWelcomePicks,
  welcomeGameTime,
  WelcomePick,
  welcomePick,
} from 'common/welcome-picks'
import { welcome } from 'web/lib/welcome-rollout'
import { WELCOME_FLOW_TOPICS } from 'common/topics'
import type { User } from 'common/user'
import { formatMoney, formatPercent } from 'common/util/format'
import { pickFirstBetMarkets } from 'common/welcome-flow'
import { BuyPanel } from 'web/components/bet/bet-panel'
import { MarketRowSkeleton } from 'web/components/browse-v2/market-card'
import { useLiveContract } from 'web/hooks/use-contract'
import { api, followTopic, followUser } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import { GuideBack, GuideHeader } from './welcome-guide'
import { loadWelcomeSlate, minimumTraders } from './welcome-market-sources'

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

export async function loadWelcomeMarkets(
  topic: string,
  userKey = 'preview'
): Promise<WelcomePick[]> {
  if (topic === 'Popular' && welcome.practice) return loadWelcomeSlate(userKey)
  const groupId = topics[topic]?.groupId
  const contracts = await api('search-markets-full', {
    term: '',
    filter: 'open',
    sort: 'score',
    contractType: 'BINARY',
    token: 'MANA',
    limit: 24,
    ...(groupId && { gids: groupId }),
  })
  return pickFirstBetMarkets(contracts, Date.now(), 3, minimumTraders).map(
    (contract) => ({ contract })
  )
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
  marketsByTopic: Partial<Record<string, WelcomePick[]>>
  saveMarkets: (topic: string, markets: WelcomePick[]) => void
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
    loadWelcomeMarkets(topic, user?.id)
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
  }, [topic, markets, finish, saveMarkets, user?.id])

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

  const openTicket = ({ contract, answer }: WelcomePick, outcome: Outcome) => {
    if (!replay)
      track('bet intent', {
        location,
        outcome,
        token: contract.token,
        contractId: contract.id,
        signedOut: !user,
        answerId: answer?.id,
      })
    setTicket({ contractId: contract.id, outcome })
  }

  const choosingAmount = welcome.practice ? ticket : undefined
  const [unavailable, setUnavailable] = useState<string[]>([])
  const available = markets && visibleWelcomePicks(markets, unavailable)
  const questions = choosingAmount
    ? available?.filter((p) => p.contract.id === choosingAmount.contractId)
    : available
  const empty = available?.length === 0
  useEffect(() => {
    if (empty && topic === 'Popular') void finish('no-markets')
  }, [empty, topic, finish])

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
            {welcome.practice ? (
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
      {!welcome.practice && (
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
          questions.map((pick) => (
            <WelcomeQuestion
              key={pick.contract.id}
              pick={pick}
              outcome={
                ticket?.contractId === pick.contract.id
                  ? ticket.outcome
                  : undefined
              }
              openTicket={openTicket}
              onUnavailable={() => {
                setUnavailable((ids) =>
                  ids.includes(pick.contract.id)
                    ? ids
                    : [...ids, pick.contract.id]
                )
                setTicket((prev) =>
                  prev?.contractId === pick.contract.id ? undefined : prev
                )
              }}
              onFilled={(amount) => {
                if (!replay)
                  track('onboarding first bet placed', {
                    contractId: pick.contract.id,
                    answerId: pick.answer?.id,
                    topic,
                    amount,
                  })
                void finish('bet')
              }}
            />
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

// A prefetch can go stale during practice. Keep the same answer in view
// and retire closed markets instead of letting a stale ticket submit.
function WelcomeQuestion({
  pick,
  outcome,
  openTicket,
  onUnavailable,
  onFilled,
}: {
  pick: WelcomePick
  outcome?: Outcome
  openTicket: (pick: WelcomePick, outcome: Outcome) => void
  onUnavailable: () => void
  onFilled: (amount: number) => void
}) {
  const contract = useLiveContract(pick.contract)
  const [, refresh] = useState(0)
  const now = Date.now()
  const game = pick.slot === 'sports' ? welcomeGameTime(contract) : undefined
  const deadline = Math.min(
    game?.at ?? Infinity,
    contract.closeTime ?? Infinity
  )
  useEffect(() => {
    const ms = deadline - Date.now()
    if (ms <= 0 || ms >= 2147483647) return
    const timer = window.setTimeout(() => refresh((n) => n + 1), ms + 1)
    return () => window.clearTimeout(timer)
  }, [deadline])
  useEffect(() => {
    if (!game?.at) return
    const timer = window.setInterval(() => refresh((n) => n + 1), 60000)
    return () => window.clearInterval(timer)
  }, [game?.at])
  const live = welcomePick(
    contract,
    now,
    minimumTraders,
    pick.answer?.id,
    pick.slot
  )
  const answer =
    pick.answer && contract.outcomeType === 'MULTIPLE_CHOICE'
      ? contract.answers.find((a) => a.id === pick.answer?.id)
      : undefined
  const versus = getVersusAnswers(contract)
  // Do not unmount an open ticket on an ordinary price update.
  const chance =
    contract.outcomeType === 'BINARY'
      ? getDisplayProbability(contract)
      : answer?.prob
  const unavailable = !outcome
    ? !live
    : chance === undefined ||
      !Number.isFinite(chance) ||
      chance <= 0 ||
      chance >= 1 ||
      !!contract.resolution ||
      (pick.slot === 'sports' && (!game || game.at <= now)) ||
      contract.token !== 'MANA' ||
      contract.deleted ||
      contract.isResolved ||
      contract.visibility !== 'public' ||
      contract.creatorBannedFromBetting ||
      (contract.closeTime !== undefined &&
        (!Number.isFinite(contract.closeTime) || contract.closeTime <= now)) ||
      (!!pick.answer && (!answer || !!answer.resolution)) ||
      (!!versus && (versus.main.id !== answer?.id || !!versus.other.resolution))
  useEffect(() => {
    if (unavailable) onUnavailable()
  }, [unavailable, onUnavailable])
  if (unavailable || chance === undefined) return null
  const label = answer
    ? contract.question + ' — ' + answer.text
    : contract.question
  return (
    <div className="space-y-2 py-3">
      <div
        className={clsx(
          'flex items-center gap-2',
          welcome.practice && 'flex-wrap'
        )}
      >
        <span
          className={clsx(
            'min-w-0 flex-1 font-medium',
            welcome.practice
              ? 'basis-3/4 break-words leading-snug'
              : 'line-clamp-2 text-sm'
          )}
        >
          {contract.question}
          {game && (
            <time
              className="text-ink-600 mt-0.5 block text-sm font-normal"
              dateTime={new Date(game.at).toISOString()}
              title={formatTimeShort(game.at)}
            >
              {game.label} {fromNow(game.at)}
            </time>
          )}
          {answer && !versus && (
            <span className="text-ink-700 mt-1 block text-sm">
              Yes means <strong>{answer.text}</strong>
            </span>
          )}
        </span>
        {!versus && (
          <span className="text-ink-700 text-sm font-semibold tabular-nums">
            {formatPercent(chance)}
          </span>
        )}
        {/* The open ticket has its own live Yes/No selector. */}
        {!outcome &&
          live &&
          (['YES', 'NO'] as const).map((outcome) => {
            const side = outcome === 'YES' ? versus?.main : versus?.other
            return (
              <button
                key={outcome}
                type="button"
                className={clsx(
                  'hover:text-ink-0 rounded-md px-2.5 py-1.5 text-sm font-semibold transition-colors',
                  welcome.practice && 'min-h-[44px] grow basis-[45%]',
                  outcome === 'YES'
                    ? 'bg-teal-600/10 text-teal-700 hover:bg-teal-700'
                    : 'bg-scarlet-500/10 text-scarlet-700 hover:bg-scarlet-700'
                )}
                aria-label={side ? undefined : `Predict ${outcome} on ${label}`}
                onClick={() => openTicket(live, outcome)}
              >
                {side ? (
                  <span className="block break-words">
                    {side.text}{' '}
                    <span className="font-normal tabular-nums">
                      {formatPercent(side.prob)}
                    </span>
                  </span>
                ) : outcome === 'YES' ? (
                  'Yes'
                ) : (
                  'No'
                )}
              </button>
            )
          })}
      </div>
      {outcome && (
        // The ticket pulls itself out by -mx-2 below sm; pad it back
        // so the list doesn't scroll sideways.
        <div
          className={clsx(
            'px-2 sm:px-0',
            welcome.practice && 'motion-safe:animate-slide-up-and-fade'
          )}
        >
          <BuyPanel
            contract={contract}
            inModal
            compact
            pseudonym={
              versus
                ? {
                    YES: {
                      pseudonymName: versus.main.text,
                      pseudonymColor: 'green',
                    },
                    NO: {
                      pseudonymName: versus.other.text,
                      pseudonymColor: 'red',
                    },
                  }
                : undefined
            }
            multiProps={
              answer && contract.outcomeType === 'MULTIPLE_CHOICE'
                ? { answers: contract.answers, answerToBuy: answer }
                : undefined
            }
            initialOutcome={outcome}
            location={location}
            onBetPlaced={(bet) => onFilled(bet.amount)}
          />
        </div>
      )}
    </div>
  )
}
