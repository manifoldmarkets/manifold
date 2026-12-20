import {
  EyeIcon,
  FireIcon,
  LightningBoltIcon,
  SearchIcon,
  StarIcon,
  TrendingDownIcon,
  TrendingUpIcon,
  UserIcon,
} from '@heroicons/react/solid'
import clsx from 'clsx'
import { orderBy } from 'lodash'
import Link from 'next/link'
import { ReactNode } from 'react'

import { AiHubMarket, AiReason, formatAiOdds } from 'common/ai-hub'
import { Answer } from 'common/answer'
import { getDisplayProbability } from 'common/calculate'
import {
  BinaryContract,
  Contract,
  contractPath,
  isMultiCpmm,
  MultiContract,
} from 'common/contract'
import { shortFormatNumber } from 'common/util/format'
import {
  ChangeBadge,
  TradeButton,
  YesNoButtons,
} from 'web/components/browse-v2/market-card'
import { ProbSparkline } from 'web/components/browse-v2/prob-sparkline'
import { getAnswerColor } from 'web/components/charts/contract/choice'
import { useLiveContract } from 'web/hooks/use-contract'
import { track } from 'web/lib/service/analytics'

// A market on the page: what the ranking knows about it, and the market.
export type AiMarketItem = { market: AiHubMarket; contract: Contract }

// The name these buttons and links report in analytics.
const LOCATION = 'ai hub'

// Not 'click browse contract': that event is one of the signals the page ranks
// by, and the page must not vote for its own picks.
const trackClick = (contract: Contract, section: string) =>
  track('click ai hub market', {
    slug: contract.slug,
    contractId: contract.id,
    section,
  })

const CARD =
  'bg-canvas-0 border-ink-200 dark:border-ink-300 flex min-w-0 flex-col rounded-xl border'
const CARD_LINK =
  'group flex min-w-0 flex-1 flex-col outline-none focus-visible:ring-primary-500 rounded-xl focus-visible:ring-2'

// The page's biggest card: the top story, with the markets on the same story
// listed under it.
export function AiLeadStory(props: {
  item: AiMarketItem
  related: AiMarketItem[]
  className?: string
}) {
  const { item, related, className } = props
  const { market } = item
  const contract = useLiveContract(item.contract)
  const isBinary = contract.outcomeType === 'BINARY'

  return (
    <article className={clsx(CARD, className)}>
      <Link
        href={contractPath(contract)}
        onClick={() => trackClick(contract, 'lead')}
        className={clsx(CARD_LINK, 'gap-3 p-4 sm:p-5')}
      >
        <Kicker market={market} />
        <div className="flex items-start justify-between gap-4">
          <h3 className="text-ink-1000 group-hover:text-primary-700 min-w-0 text-xl font-bold leading-snug sm:text-2xl">
            {contract.question}
          </h3>
          {isBinary && (
            <BinaryOdds
              contract={contract as BinaryContract}
              market={market}
              large
            />
          )}
        </div>
        {isMultiCpmm(contract) && (
          <AnswerBars contract={contract as MultiContract} max={4} />
        )}
        {isBinary && !contract.resolution && (
          <ProbSparkline
            contract={contract as BinaryContract}
            className="min-h-[4rem] flex-1 sm:min-h-[5rem]"
          />
        )}
        <MoreReasons reasons={market.reasons.slice(1)} />
        <div className="mt-auto flex items-center justify-between gap-2">
          <Traders contract={contract} />
          <BetButtons contract={contract} />
        </div>
      </Link>
      <Related items={related} section="lead related" />
    </article>
  )
}

export function AiStoryCard(props: {
  item: AiMarketItem
  related: AiMarketItem[]
  className?: string
}) {
  const { item, related, className } = props
  const { market } = item
  const contract = useLiveContract(item.contract)
  const isBinary = contract.outcomeType === 'BINARY'

  return (
    <article className={clsx(CARD, className)}>
      <Link
        href={contractPath(contract)}
        onClick={() => trackClick(contract, 'story')}
        className={clsx(CARD_LINK, 'gap-2.5 p-4')}
      >
        <Kicker market={market} />
        <div className="flex items-start justify-between gap-3">
          <h3 className="text-ink-1000 group-hover:text-primary-700 line-clamp-3 min-w-0 font-semibold leading-snug">
            {contract.question}
          </h3>
          {isBinary && (
            <BinaryOdds contract={contract as BinaryContract} market={market} />
          )}
        </div>
        {isMultiCpmm(contract) && (
          <AnswerBars
            contract={contract as MultiContract}
            max={related.length > 0 ? 2 : 4}
          />
        )}
        {isBinary && !contract.resolution && (
          <ProbSparkline
            contract={contract as BinaryContract}
            className="max-h-40 min-h-[3rem] flex-1"
          />
        )}
        <div className="mt-auto flex items-center justify-between gap-2 pt-1">
          <Traders contract={contract} />
          <BetButtons contract={contract} compact />
        </div>
      </Link>
      <Related items={related} section="story related" />
    </article>
  )
}

// A titled list of one-line markets ("Biggest moves today").
export function AiMarketList(props: {
  title: string
  items: AiMarketItem[]
  section: string
  // The line under each question.
  detail: (market: AiHubMarket) => string
  // For a market with answers, show the answer that moved most today, not
  // the likeliest one.
  showMover?: boolean
  empty: string
}) {
  const { title, items, section, detail, showMover, empty } = props
  return (
    <section className={clsx(CARD, 'px-4 py-3')}>
      <h3 className="text-ink-1000 pb-1 font-semibold">{title}</h3>
      {items.length === 0 ? (
        <p className="text-ink-500 py-3 text-sm">{empty}</p>
      ) : (
        <ul className="divide-ink-200 dark:divide-ink-300 divide-y">
          {items.map((item) => (
            <li key={item.contract.id}>
              <MarketRow
                item={item}
                section={section}
                detail={detail(item.market)}
                showMover={showMover}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Related(props: { items: AiMarketItem[]; section: string }) {
  const { items, section } = props
  if (items.length === 0) return null
  return (
    <div className="border-ink-200 dark:border-ink-300 border-t px-4 pb-1 pt-2.5 sm:px-5">
      <span className="text-ink-500 text-xs font-medium">
        On the same story
      </span>
      <ul>
        {items.map((item) => (
          <li key={item.contract.id}>
            <MarketRow item={item} section={section} />
          </li>
        ))}
      </ul>
    </div>
  )
}

function MarketRow(props: {
  item: AiMarketItem
  section: string
  detail?: string
  showMover?: boolean
}) {
  const { item, section, detail, showMover } = props
  const { contract, market } = item
  return (
    <Link
      href={contractPath(contract)}
      onClick={() => trackClick(contract, section)}
      className="group flex items-center gap-3 py-2 outline-none"
    >
      <div className="min-w-0 flex-1">
        <div className="text-ink-900 group-hover:text-primary-700 line-clamp-2 text-sm font-medium leading-snug group-focus-visible:underline">
          {contract.question}
        </div>
        {detail && (
          <div className="text-ink-500 truncate pt-0.5 text-xs">{detail}</div>
        )}
      </div>
      <RowOdds contract={contract} market={market} showMover={showMover} />
    </Link>
  )
}

const REASON_ICON: Record<
  AiReason['kind'],
  React.ComponentType<{ className?: string }>
> = {
  pinned: StarIcon,
  breaking: LightningBoltIcon,
  traders: FireIcon,
  views: EyeIcon,
  clicks: SearchIcon,
  move: TrendingUpIcon,
}

// Why the market is here, in one line: its strongest reason.
function Kicker(props: { market: AiHubMarket }) {
  const { market } = props
  const reason = market.reasons.at(0)
  const down = reason?.kind === 'move' && market.probChangeDay < 0
  const Icon = !reason
    ? UserIcon
    : down
    ? TrendingDownIcon
    : REASON_ICON[reason.kind]
  const text =
    reason?.text ??
    `${market.tradersDay} ${
      market.tradersDay === 1 ? 'trader' : 'traders'
    } today`
  return (
    <span
      className={clsx(
        'flex min-w-0 items-center gap-1 text-xs font-semibold',
        !reason
          ? 'text-ink-500'
          : reason.kind === 'move'
          ? down
            ? 'text-scarlet-500'
            : 'text-teal-600'
          : reason.kind === 'pinned'
          ? 'text-amber-600 dark:text-amber-400'
          : 'text-primary-700'
      )}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="truncate">{text}</span>
    </span>
  )
}

function MoreReasons(props: { reasons: AiReason[] }) {
  const { reasons } = props
  if (reasons.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1.5">
      {reasons.map((reason) => (
        <span
          key={reason.kind}
          className="bg-ink-100 text-ink-700 rounded-full px-2 py-0.5 text-xs"
        >
          {reason.text}
        </span>
      ))}
    </div>
  )
}

// Today's move in whole points, or nothing when it rounds to none.
function DayChange(props: { change: number | undefined }) {
  const { change } = props
  const points =
    change !== undefined && Number.isFinite(change)
      ? Math.round(Math.abs(change) * 100)
      : 0
  if (change === undefined || points < 1) return null
  return <ChangeBadge up={change > 0} points={points} />
}

function BinaryOdds(props: {
  contract: BinaryContract
  market: AiHubMarket
  large?: boolean
}) {
  const { contract, market, large } = props
  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      <span
        className={clsx(
          'text-ink-1000 font-semibold tabular-nums leading-none',
          large ? 'text-3xl sm:text-4xl' : 'text-2xl'
        )}
      >
        {formatAiOdds(getDisplayProbability(contract))}
      </span>
      <DayChange change={market.probChangeDay} />
    </div>
  )
}

const answerProb = (answer: Answer) =>
  Number.isFinite(answer.prob) ? answer.prob : 0

// The answers still in play, likeliest first.
const liveAnswers = (contract: MultiContract) =>
  orderBy(
    contract.answers.filter((a) => !a.resolution && !a.isOther),
    (a) => -answerProb(a)
  )

function AnswerBars(props: { contract: MultiContract; max: number }) {
  const { contract, max } = props
  const answers = liveAnswers(contract)
  const shown = answers.slice(0, max)
  const more = answers.length - shown.length
  if (shown.length === 0) return null
  return (
    <div className="flex flex-col gap-1.5">
      {shown.map((answer) => {
        const prob = answerProb(answer)
        return (
          <div
            key={answer.id}
            className="bg-ink-100 dark:bg-ink-200 relative overflow-hidden rounded-md"
          >
            <div
              className="absolute inset-y-0 left-0 opacity-60 dark:opacity-40"
              style={{
                width: `${Math.max(0, Math.min(1, prob)) * 100}%`,
                backgroundColor: getAnswerColor(answer),
              }}
            />
            <div className="relative flex items-center justify-between gap-3 px-2.5 py-1 text-sm">
              <span className="text-ink-900 truncate">{answer.text}</span>
              <span className="text-ink-1000 shrink-0 font-semibold tabular-nums">
                {formatAiOdds(prob)}
              </span>
            </div>
          </div>
        )
      })}
      {more > 0 && (
        <span className="text-ink-500 text-xs">
          +{more} more {more === 1 ? 'answer' : 'answers'}
        </span>
      )}
    </div>
  )
}

// The price at the end of a one-line row. A market with answers shows one of
// them: its name, its odds and its own move today. That is the likeliest
// answer, or in a list of moves, the one that moved.
function RowOdds(props: {
  contract: Contract
  market: AiHubMarket
  showMover?: boolean
}) {
  const { contract, market, showMover } = props
  let label: ReactNode = null
  let prob: number | undefined
  let change: number | undefined
  if (contract.outcomeType === 'BINARY') {
    prob = getDisplayProbability(contract as BinaryContract)
    change = market.probChangeDay
  } else if (isMultiCpmm(contract)) {
    const { answers } = contract as MultiContract
    const mover = showMover
      ? answers.find((a) => a.id === market.moverAnswerId)
      : undefined
    const answer = mover ?? liveAnswers(contract as MultiContract).at(0)
    if (answer) {
      label = (
        <span className="text-ink-600 max-w-[7rem] truncate text-xs sm:max-w-[10rem]">
          {answer.text}
        </span>
      )
      prob = answerProb(answer)
      // The mover's change is the one the ranking read; any other answer
      // carries its own.
      change =
        answer.id === market.moverAnswerId
          ? market.probChangeDay
          : answer.probChanges?.day
    }
  }
  if (prob === undefined) return null
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {label}
      <span className="text-ink-1000 text-sm font-semibold tabular-nums">
        {formatAiOdds(prob)}
      </span>
      <DayChange change={change} />
    </span>
  )
}

function Traders(props: { contract: Contract }) {
  const count = props.contract.uniqueBettorCount ?? 0
  return (
    <span
      className="text-ink-500 flex items-center gap-0.5 text-xs tabular-nums"
      title={`${count} ${count === 1 ? 'trader' : 'traders'}`}
    >
      <UserIcon className="h-3 w-3" aria-hidden />
      {shortFormatNumber(count)}
    </span>
  )
}

function BetButtons(props: { contract: Contract; compact?: boolean }) {
  const { contract, compact } = props
  return contract.outcomeType === 'BINARY' ? (
    <YesNoButtons
      contract={contract as BinaryContract}
      compact={compact}
      location={LOCATION}
    />
  ) : (
    <TradeButton contract={contract} compact={compact} location={LOCATION} />
  )
}
