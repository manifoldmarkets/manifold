import { useCallback, useState } from 'react'

import { Answer } from 'common/answer'
import { DisplayUser } from 'common/api/user-types'
import { Bet } from 'common/bet'
import { getTradesTitle, isBetCountCapped } from 'common/bet-count'
import { ContractComment } from 'common/comment'
import {
  BinaryContract,
  Contract,
  isMultiCpmm,
  PerpContract,
} from 'common/contract'
import { buildArray } from 'common/util/array'
import { maybePluralize, shortFormatNumber } from 'common/util/format'
import { BetsTabContent } from 'web/components/contract/bets-tab-content'
import { CommentsTabContent } from 'web/components/contract/comments-tab-content'
import { UserPositionsTable } from 'web/components/contract/user-positions-table'
import { PerpHoldersTab } from 'web/components/perps/perp-holders-tab'
import { PerpTradesTab } from 'web/components/perps/perp-trades-tab'
import { useHashInUrlPageRouter } from 'web/hooks/use-hash-in-url-page-router'
import { track } from 'web/lib/service/analytics'
import { Col } from '../layout/col'
import { ControlledTabs } from '../layout/tabs'

export function ContractTabs(props: {
  staticContract: Contract
  liveContract: Contract
  bets: Bet[]
  comments: ContractComment[]
  replyTo?: Answer | Bet
  setReplyTo?: (replyTo?: Answer | Bet) => void
  cancelReplyToAnswer?: () => void
  blockedUserIds: string[]
  activeIndex: number
  setActiveIndex: (i: number) => void
  totalBets: number
  totalBetsUnknown?: boolean
  totalPositions: number
  pinnedComments: ContractComment[]
  totalComments: number
  totalCommentsUnknown?: boolean
  setGraphUser?: (user: DisplayUser | undefined) => void
  setHideGraph?: (hide: boolean) => void
}) {
  const {
    staticContract,
    liveContract,
    comments,
    bets,
    replyTo,
    setReplyTo,
    blockedUserIds,
    activeIndex,
    setActiveIndex,
    totalBets,
    totalBetsUnknown,
    pinnedComments,
    totalCommentsUnknown,
    setGraphUser,
    setHideGraph,
  } = props

  const highlightedCommentId = useHashInUrlPageRouter('')

  const [totalPositions, setTotalPositions] = useState(props.totalPositions)
  const [totalComments, setTotalComments] = useState(props.totalComments)

  const isPerp = liveContract.mechanism === 'perp'
  // Perps don't live in `contract_bets`; getContractParams counts their
  // trades/positions from the perp tables instead, so totalBets and
  // totalPositions are real for them too. Seed from those, then let the tabs
  // refresh the counts after mount — separate counters keep the CPMM totals
  // untouched when the page is a binary market.
  const [totalPerpTrades, setTotalPerpTrades] = useState(isPerp ? totalBets : 0)
  const [totalPerpHolders, setTotalPerpHolders] = useState(
    isPerp ? props.totalPositions : 0
  )
  // The trades tab reports loaded-rows-so-far — a lower bound while its
  // pagination is in progress — so never let it shrink the seeded count.
  const reportPerpTrades = useCallback(
    (n: number) => setTotalPerpTrades((prev) => Math.max(prev, n)),
    []
  )

  const commentsTitle = totalCommentsUnknown
    ? 'Comments'
    : (totalComments > 0 ? `${shortFormatNumber(totalComments)} ` : '') +
      maybePluralize('Comment', totalComments)

  const isCapped = isBetCountCapped(liveContract.outcomeType, totalBets)
  // A count that stopped at its cap, or could not be read, is only a floor.
  // The market can hold more trades than it says, so the list ends when a
  // page comes back empty.
  const totalBetsIsFloor = !!totalBetsUnknown || isCapped
  const tradesTitle = getTradesTitle(totalBets, {
    isCapped,
    isUnknown: !!totalBetsUnknown,
  })

  const positionsTitle =
    (totalPositions > 0 ? `${shortFormatNumber(totalPositions)} ` : '') +
    maybePluralize('Holder', totalPositions)

  const perpTradesTitle =
    (totalPerpTrades > 0 ? `${shortFormatNumber(totalPerpTrades)} ` : '') +
    maybePluralize('Trade', totalPerpTrades)

  const perpHoldersTitle =
    (totalPerpHolders > 0 ? `${shortFormatNumber(totalPerpHolders)} ` : '') +
    maybePluralize('Holder', totalPerpHolders)

  return (
    <ControlledTabs
      labelClassName="!text-base"
      className="mb-4"
      activeIndex={activeIndex}
      onClick={(title, i) => {
        setActiveIndex(i)
        track(
          `click ${
            title === commentsTitle
              ? 'comments'
              : title === tradesTitle
              ? 'trades'
              : title === positionsTitle
              ? 'positions'
              : 'contract'
          } tab`
        )
      }}
      tabs={buildArray(
        {
          title: commentsTitle,
          content: (
            <CommentsTabContent
              staticContract={staticContract}
              liveContract={liveContract}
              comments={comments}
              pinnedComments={pinnedComments}
              setTotalComments={setTotalComments}
              totalComments={totalComments}
              blockedUserIds={blockedUserIds}
              replyTo={replyTo}
              clearReply={() => setReplyTo?.(undefined)}
              className="-ml-2 -mr-1"
              highlightCommentId={highlightedCommentId}
            />
          ),
        },
        totalBets > 0 &&
          (liveContract.mechanism === 'cpmm-1' ||
            isMultiCpmm(liveContract)) && {
            title: positionsTitle,
            content: (
              <UserPositionsTable
                key={liveContract.id}
                contract={liveContract as BinaryContract}
                setTotalPositions={setTotalPositions}
                setGraphUser={setGraphUser}
                setHideGraph={setHideGraph}
              />
            ),
          },
        totalBets > 0 &&
          !isPerp && {
            title: tradesTitle,
            content: (
              <Col className={'gap-4'}>
                <BetsTabContent
                  key={liveContract.id}
                  contract={liveContract}
                  bets={bets}
                  totalBets={totalBets}
                  totalBetsIsFloor={totalBetsIsFloor}
                  setReplyToBet={setReplyTo}
                  setGraphUser={setGraphUser}
                  setHideGraph={setHideGraph}
                />
              </Col>
            ),
          },
        isPerp && {
          title: perpHoldersTitle,
          content: (
            <PerpHoldersTab
              key={liveContract.id}
              contract={liveContract as PerpContract}
              setTotalHolders={setTotalPerpHolders}
            />
          ),
        },
        isPerp && {
          title: perpTradesTitle,
          content: (
            <PerpTradesTab
              key={liveContract.id}
              contract={liveContract as PerpContract}
              setTotalTrades={reportPerpTrades}
            />
          ),
        }
      )}
    />
  )
}
