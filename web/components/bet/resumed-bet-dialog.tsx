import {
  BinaryContract,
  Contract,
  CPMMMultiContract,
  isMultiCpmm,
  tradingAllowed,
} from 'common/contract'
import {
  PendingBet,
  readPendingBet,
  SIGNED_OUT_BET_RESUME_EVENT,
} from 'common/signed-out-bet'
import { useRouter } from 'next/router'
import { useEffect, useRef, useState } from 'react'

import { useContract, useLiveContractWithStatus } from 'web/hooks/use-contract'
import { track } from 'web/lib/service/analytics'
import { BetDialog, MultiBetDialog } from './bet-dialog'
import { TradeDialog } from './trade-ticket'

const MARKET_PAGE = '/[username]/[contractSlug]'

export function ResumedBetDialog(props: {
  bet: PendingBet
  onDone: () => void
}) {
  const { bet, onDone } = props
  const contract = useContract(bet.contractId)

  useEffect(() => {
    if (contract === null) onDone()
  }, [contract])

  if (!contract) return null
  return (
    <ResumedTicket
      key={bet.createdTime}
      contract={contract}
      bet={bet}
      onDone={onDone}
    />
  )
}

// The same dialog the pressed button opens for someone who is signed in.
function ResumedTicket(props: {
  contract: Contract
  bet: PendingBet
  onDone: () => void
}) {
  const { bet, onDone } = props
  const { contract: live, hasLoaded } = useLiveContractWithStatus(
    props.contract
  )
  // A broadcast can overtake the fetched row even if the batch stalls.
  const contract =
    hasLoaded ||
    (live.lastUpdatedTime ?? 0) > (props.contract.lastUpdatedTime ?? 0)
      ? live
      : props.contract
  // Expiry only matters until the ticket opens.
  const opened = useRef(false)
  const valid = opened.current || !!readPendingBet(bet, Date.now())
  // Wait for new answers, but a failed live fetch never calls back.
  const [timedOut, setTimedOut] = useState(false)
  const waitingForAnswer = valid && !!bet.answerId && !hasLoaded && !timedOut
  useEffect(() => {
    if (!waitingForAnswer) return
    const timer = window.setTimeout(() => setTimedOut(true), 5000)
    return () => window.clearTimeout(timer)
  }, [waitingForAnswer])
  const router = useRouter()
  const isMulti = isMultiCpmm(contract)
  const answer =
    !waitingForAnswer &&
    bet.answerId &&
    isMulti &&
    contract.outcomeType === 'MULTIPLE_CHOICE'
      ? contract.answers.find((a) => a.id === bet.answerId)
      : undefined
  // The markets a row's Bet button opens a ticket for.
  const canTrade =
    (!bet.answerId || !!answer) &&
    tradingAllowed(contract, answer) &&
    (contract.mechanism === 'cpmm-1' || isMulti)
  // The market's own page already shows a ticket for it. That page is found
  // by slug alone, so a link with an old username still counts.
  const onOwnPage =
    router.pathname === MARKET_PAGE &&
    router.query.contractSlug === contract.slug
  const show = valid && canTrade && !onOwnPage

  useEffect(() => {
    if (waitingForAnswer) return
    if (!show) {
      onDone()
      return
    }
    if (opened.current) return
    opened.current = true
    // Only a press that was part of the test is reported, like its exposure.
    if (!bet.enrolled) return
    track(SIGNED_OUT_BET_RESUME_EVENT, {
      contractId: contract.id,
      location: bet.location,
      outcome: bet.outcome,
      forced: !!bet.forced,
      ms: Date.now() - bet.createdTime,
    })
  }, [waitingForAnswer, show])

  if (!show) return null
  const setOpen = (open: boolean) => {
    if (!open) onDone()
  }
  if (answer && isMulti && contract.outcomeType === 'MULTIPLE_CHOICE') {
    return (
      <TradeDialog
        contract={contract}
        multiProps={{ answers: contract.answers, answerToBuy: answer }}
        open
        setOpen={setOpen}
        title={answer.text}
        question={contract.question}
        trackingLocation={bet.location}
        initialOutcome={bet.outcome}
      />
    )
  }
  return isMulti ? (
    <MultiBetDialog
      contract={contract as CPMMMultiContract}
      open
      setOpen={setOpen}
    />
  ) : (
    <BetDialog
      contract={contract as BinaryContract}
      open
      setOpen={setOpen}
      trackingLocation={bet.location}
      initialOutcome={bet.outcome}
    />
  )
}
