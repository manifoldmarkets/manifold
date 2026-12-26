import {
  ChevronDownIcon,
  LockClosedIcon,
  LockOpenIcon,
  XIcon,
} from '@heroicons/react/outline'
import clsx from 'clsx'
import { capitalize, uniq } from 'lodash'
import { useEffect, useId, useRef, useState } from 'react'
import toast from 'react-hot-toast'

import {
  useContractBets,
  useUnfilledBetsAndBalanceByUserId,
} from 'client-common/hooks/use-bets'
import { useEvent } from 'client-common/hooks/use-event'
import { getLimitBetReturns, MultiBetProps } from 'client-common/lib/bet'
import { APIParams } from 'common/api/schema'
import { Bet, LimitBet } from 'common/bet'
import { calculateCpmmAmountToBuyShares } from 'common/calculate-cpmm'
import {
  isBinaryMulti,
  isMultiCpmm,
  MarketContract,
  MAX_CPMM_PROB,
  MAX_STONK_PROB,
  MIN_CPMM_PROB,
  MIN_STONK_PROB,
  MultiContract,
} from 'common/contract'
import { TRADE_TERM } from 'common/envs/constants'
import {
  getVerificationStatus,
  PROMPT_USER_VERIFICATION_MESSAGES,
} from 'common/gidx/user'
import { CandidateBet } from 'common/new-bet'
import { getFormattedMappedValue } from 'common/pseudo-numeric'
import { getStonkDisplayShares, STONK_NO, STONK_YES } from 'common/stonk'
import { STREAK_MILESTONES } from 'common/store-review'
import {
  getCustomYesButtonText,
  getCustomNoButtonText,
} from 'common/shop/items'
import {
  getTierIndexFromLiquidity,
  getTierIndexFromLiquidityAndAnswers,
} from 'common/tier'
import {
  formatLargeNumber,
  formatMoney,
  formatOutcomeLabel,
  formatPercent,
  formatWithToken,
} from 'common/util/format'
import { floatingEqual } from 'common/util/math'
import { removeUndefinedProps } from 'common/util/object'
import { LuShare } from 'react-icons/lu'
import { useFocus } from 'web/hooks/use-focus'
import { useIsMobile } from 'web/hooks/use-is-mobile'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'
import { useShowOrderBook } from 'web/hooks/use-show-order-book'
import { useStoreReviewNudge } from 'web/hooks/use-store-review-nudge'
import { usePrivateUser, useUser } from 'web/hooks/use-user'
import { api, APIError } from 'web/lib/api/api'
import { firebaseLogin } from 'web/lib/firebase/users'
import { track, withTracking } from 'web/lib/service/analytics'
import { isAndroid, isIOS } from 'web/lib/util/device'
import { onSignedOutBetPress } from 'web/lib/util/signed-out-bet'
import { showsSideProbability, versusSide, versusSideProb } from 'common/versus'
import { getBetSharePrice } from 'common/share-bet'
import { Button } from '../buttons/button'
import { WarningConfirmationButton } from '../buttons/warning-confirmation-button'
import { getAnswerColor, getPseudonym } from '../charts/contract/choice'
import { LocationMonitor } from '../gidx/location-monitor'
import { Col } from '../layout/col'
import { Row } from '../layout/row'
import { AmountInput, BuyAmountInput } from '../widgets/amount-input'
import { ChoicesToggleGroup } from '../widgets/choices-toggle-group'
import { LiveRegion } from '../widgets/live-region'
import { SliderColor } from '../widgets/slider'
import { Tooltip } from '../widgets/tooltip'
import LimitOrderPanel from './limit-order-panel'
import { MoneyDisplay } from './money-display'
import {
  calculateOrderFillParams,
  OrderBookPanel,
  OrderClickData,
  YourOrders,
} from './order-book'
import { ShareBetModal } from './share-bet'
import { YesNoSelector } from './yes-no-selector'
import { isNextMarketPromptLocation } from 'common/next-market-prompt'
import { setLastPageBet } from 'web/hooks/use-next-market-prompt'
import { useIsMarketPageBet } from 'web/hooks/use-answer-bet-tracking-location'
import { TradePanelLayout } from './trade-panel-layout'

const WAIT_TO_DISMISS = 3000
export type BinaryOutcomes = 'YES' | 'NO' | undefined
export type TicketDraft = {
  outcome?: BinaryOutcomes
  betType?: 'Market' | 'Limit'
  amount?: number
}
type BuyPanelProps = {
  contract: MarketContract
  multiProps?: MultiBetProps
  onBuySuccess?: () => void
  /** Called once on the first positive fill, independently of dismissal. */
  onBetPlaced?: (bet: Bet) => void
  initialOutcome?: BinaryOutcomes
  /** Pre-fills the amount input, e.g. with the amount just bet elsewhere. */
  initialAmount?: number
  location?: string
  replyToCommentId?: string
  feedReason?: string
  pseudonym?: {
    YES: {
      pseudonymName: string
      pseudonymColor: SliderColor
    }
    NO: {
      pseudonymName: string
      pseudonymColor: SliderColor
    }
  }
  children?: React.ReactNode | ((outcome: BinaryOutcomes) => React.ReactNode)
  alwaysShowOutcomeSwitcher?: boolean
  className?: string
  /** Keep the trade ticket compact and put orders in a separate view. */
  compact?: boolean
  /** The panel starts from what is in here, and keeps it up to date. */
  draftRef?: React.MutableRefObject<TicketDraft>
}

export function BuyPanel(
  props: BuyPanelProps & {
    inModal: boolean
  }
) {
  const {
    contract,
    initialOutcome,
    location = 'bet panel',
    inModal,
    alwaysShowOutcomeSwitcher,
    children,
    pseudonym,
    className,
  } = props

  const user = useUser()
  const isCreatorBanned =
    !!user &&
    user.id === contract.creatorId &&
    contract.creatorBannedFromBetting === true
  const customYesText = getCustomYesButtonText(user?.entitlements)
  const customNoText = getCustomNoButtonText(user?.entitlements)
  const isPseudoNumeric = contract.outcomeType === 'PSEUDO_NUMERIC'
  const isStonk = contract.outcomeType === 'STONK'

  const [outcome, setOutcome] = useState<BinaryOutcomes>(initialOutcome)
  const [isPanelBodyVisible, setIsPanelBodyVisible] = useState(!!initialOutcome)
  const cancelDismissTimerRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    if (initialOutcome) {
      setOutcome(initialOutcome)
      setIsPanelBodyVisible(true)
    }
  }, [initialOutcome])

  function onOutcomeChoice(choice: 'YES' | 'NO') {
    if (outcome === choice && !initialOutcome) {
      setOutcome(undefined)
      setIsPanelBodyVisible(false)
    } else {
      track('bet intent', {
        location,
        // The side that was selected before this press, if any.
        option: outcome,
        outcome: choice,
        contractId: contract.id,
        signedOut: !user,
        token: contract.token,
        boosted: contract.boosted,
      })
      // Only once auth has settled on nobody: sign-in must not open at an
      // account that is still loading.
      if (user === null)
        onSignedOutBetPress({
          contractId: contract.id,
          location,
          surface: 'ticket',
          outcome: choice,
        })

      setOutcome(choice)
      setIsPanelBodyVisible(true)
      // Cancel dismiss timer if user is switching outcomes
      if (cancelDismissTimerRef.current) {
        cancelDismissTimerRef.current()
      }
    }
  }
  return (
    <Col>
      {isCreatorBanned ? (
        <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
          <span className="font-medium">Betting disabled:</span> You have
          blocked yourself from betting on this market. Contact a moderator if
          you need this reversed.
        </div>
      ) : !isPanelBodyVisible ? (
        <Col>
          <Row className={clsx('mb-2 w-full items-center gap-2')}>
            <YesNoSelector
              className="flex-1"
              btnClassName="flex-1 px-2 sm:px-6"
              selected={outcome}
              highlight
              onSelect={(choice) => {
                onOutcomeChoice(choice)
              }}
              yesLabel={
                isPseudoNumeric
                  ? 'HIGHER'
                  : isStonk
                  ? STONK_YES
                  : customYesText ?? 'YES'
              }
              noLabel={
                isPseudoNumeric
                  ? 'LOWER'
                  : isStonk
                  ? STONK_NO
                  : customNoText ?? 'NO'
              }
              includeWordBet={!isStonk && !customYesText}
            />
          </Row>
        </Col>
      ) : isPanelBodyVisible && !isCreatorBanned ? (
        <BuyPanelBody
          {...props}
          className={clsx('-mx-2 sm:mx-0', className)}
          outcome={outcome}
          setOutcome={setOutcome}
          onClose={
            inModal || alwaysShowOutcomeSwitcher
              ? undefined
              : () => {
                  setIsPanelBodyVisible(false)
                  if (initialOutcome == undefined) {
                    setOutcome(undefined)
                  }
                }
          }
          pseudonym={pseudonym}
          cancelDismissTimerRef={cancelDismissTimerRef}
        >
          {children}
        </BuyPanelBody>
      ) : null}
    </Col>
  )
}

export const BuyPanelBody = (
  props: BuyPanelProps & {
    outcome?: BinaryOutcomes
    setOutcome: (outcome: 'YES' | 'NO') => void
    onClose?: () => void
    outcomeControl?: React.ReactNode
    cancelDismissTimerRef?: React.MutableRefObject<(() => void) | null>
  }
) => {
  const {
    contract,
    multiProps,
    outcome,
    setOutcome,
    onBuySuccess,
    onBetPlaced,
    initialAmount,
    location = 'bet panel',
    onClose,
    replyToCommentId,
    feedReason,
    className,
    children,
    outcomeControl,
    cancelDismissTimerRef,
    compact = false,
    draftRef,
  } = props

  // Dialogs remember whether the book was left open, on the account.
  const [showOrders, setShowOrders] = useShowOrderBook(compact)
  // Bumped when the user opens the book, so only that scrolls it into view.
  const [revealOrders, setRevealOrders] = useState(0)
  const ordersId = useId()
  const tradeFormRef = useRef<HTMLDivElement>(null)

  const user = useUser()
  const isCreatorBanned =
    !!user &&
    user.id === contract.creatorId &&
    contract.creatorBannedFromBetting === true
  const customYesText = getCustomYesButtonText(user?.entitlements)
  const customNoText = getCustomNoButtonText(user?.entitlements)
  const privateUser = usePrivateUser()
  const tryOfferReview = useStoreReviewNudge('streak-milestone')
  const reviewNudgeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )
  useEffect(() => {
    return () => {
      if (reviewNudgeTimeoutRef.current) {
        clearTimeout(reviewNudgeTimeoutRef.current)
      }
    }
  }, [])
  const liquidityTier =
    'answers' in contract
      ? getTierIndexFromLiquidityAndAnswers(
          contract.totalLiquidity,
          contract.answers.length
        )
      : getTierIndexFromLiquidity(contract.totalLiquidity)

  const { unfilledBets: allUnfilledBets, balanceByUserId } =
    useUnfilledBetsAndBalanceByUserId(
      contract.id,
      (params) => api('bets', params),
      (params) => api('users/by-id/balance', params),
      useIsPageVisible
    )

  const unfilledBetsMatchingAnswer = allUnfilledBets.filter(
    (b) => b.answerId === multiProps?.answerToBuy?.id
  )

  const isBinaryMC = isBinaryMulti(contract)
  const binaryMCColors = isBinaryMC
    ? (contract as MultiContract).answers.map(getAnswerColor)
    : undefined

  // On a versus market `outcome` is relative to `answerToBuy`; this is the
  // answer the user is actually backing.
  const versusBetSide =
    isBinaryMC && multiProps && outcome
      ? versusSide(contract, { answerId: multiProps.answerToBuy.id, outcome })
      : undefined
  const binaryMCOutcomeLabel = versusBetSide?.answer.text
  // Versus markets and renamed binary sides (e.g. Republican/Democratic) show
  // probabilities for the side being bought; otherwise buying NO reads as the
  // answer's probability going down (see showsSideProbability).
  const showsSideProb = showsSideProbability(contract, props.pseudonym)
  const isCashContract = contract.token === 'CASH'

  const quickAddButtonSize =
    liquidityTier === 0 ||
    (isMultiCpmm(contract) &&
      liquidityTier === 1 &&
      !contract.shouldAnswersSumToOne)
      ? 'small'
      : undefined

  const initialBetAmount = draftRef?.current.amount
    ? draftRef.current.amount
    : isCashContract
    ? 1
    : quickAddButtonSize === 'small'
    ? 10
    : 50

  const [betAmount, setBetAmount] = useState<number | undefined>(
    initialAmount ?? initialBetAmount
  )

  const [error, setError] = useState<string | undefined>()
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submittedBet, setSubmittedBet] = useState<
    | (LimitBet & {
        expired: boolean
        toastId: string
      })
    | null
  >(null)

  const [manaSlippageProtection, setManaSlippageProtection] =
    usePersistentLocalState(false, 'mana-slippage-protection')
  const [cashSlippageProtection, setCashSlippageProtection] =
    usePersistentLocalState(true, 'cash-slippage-protection')
  const slippageProtection = isCashContract
    ? cashSlippageProtection
    : manaSlippageProtection
  const [inputRef, focusAmountInput] = useFocus()

  // State for share row
  const [isSharing, setIsSharing] = useState(false)
  const [lastBetDetails, setLastBetDetails] = useState<Bet | null>(null)

  // State for editing payout
  const [isEditingPayout, setIsEditingPayout] = useState(false)
  const [editablePayout, setEditablePayout] = useState<number | undefined>(
    undefined
  )

  // Timeout reference for dismiss timer
  const [dismissTimeoutRef, setDismissTimeoutRef] =
    useState<NodeJS.Timeout | null>(null)

  const isCpmmMulti = isMultiCpmm(contract)
  if (isCpmmMulti && !multiProps) {
    throw new Error('multiProps must be defined for cpmm-multi-1')
  }

  const shouldAnswersSumToOne =
    'shouldAnswersSumToOne' in contract ? contract.shouldAnswersSumToOne : false

  const unfilledBets =
    isCpmmMulti && !shouldAnswersSumToOne
      ? unfilledBetsMatchingAnswer
      : allUnfilledBets

  const isPseudoNumeric = contract.outcomeType === 'PSEUDO_NUMERIC'
  const isStonk = contract.outcomeType === 'STONK'

  const limitBets = useContractBets(
    contract.id,
    removeUndefinedProps({
      userId: user?.id,
      enabled: !!user?.id,
      afterTime: contract?.lastBetTime ?? user?.lastBetTime,
    }),
    useIsPageVisible,
    (params) => api('bets', params)
  )
  const updatedBet = limitBets.find((b) => b.id === submittedBet?.id)
  const isMarketPageBet = useIsMarketPageBet()
  const recordedBetIds = useRef(new Set<string>())
  const recordBetPlaced = useEvent((bet: Bet) => {
    if (
      !Number.isFinite(bet.amount) ||
      bet.amount <= 0 ||
      recordedBetIds.current.has(bet.id)
    )
      return
    recordedBetIds.current.add(bet.id)
    if (isMarketPageBet && isNextMarketPromptLocation(location)) {
      setLastPageBet({
        contractId: contract.id,
        userId: bet.userId,
        location,
        betId: bet.id,
        amount: bet.amount,
        outcome: bet.outcome,
        answerId: bet.answerId,
        token: contract.token,
        time: Date.now(),
      })
    }
    onBetPlaced?.(bet)
  })
  useEffect(() => {
    if (!submittedBet) return
    if (
      updatedBet?.isFilled ||
      updatedBet?.isCancelled ||
      submittedBet.expired ||
      (updatedBet?.expiresAt && Date.now() > updatedBet.expiresAt)
    ) {
      const amountFilled = updatedBet?.amount ?? submittedBet.amount
      const sharesFilled = updatedBet?.shares ?? submittedBet.shares
      const orderAmount = updatedBet?.orderAmount ?? submittedBet.orderAmount
      toast.success(
        `${formatMoney(amountFilled)}/${formatMoney(
          orderAmount
        )} filled for ${formatMoney(sharesFilled)} payout`,
        {
          duration: 5000,
          id: submittedBet.toastId,
        }
      )
      setSubmittedBet(null)
      setIsSubmitting(false)
      const finalBetDetails = updatedBet ?? submittedBet
      if (finalBetDetails) {
        setLastBetDetails(finalBetDetails)
        setIsSharing(false)
        recordBetPlaced(finalBetDetails)
        const timeoutId = setTimeout(() => {
          callOnBuySuccess()
        }, WAIT_TO_DISMISS)
        setDismissTimeoutRef(timeoutId)
      } else {
        setLastBetDetails(null)
        callOnBuySuccess()
      }
    }
  }, [updatedBet, submittedBet])

  const [betTypeSetting, setBetTypeSetting] = useState<'Market' | 'Limit'>(
    draftRef?.current.betType ?? 'Market'
  )
  useEffect(() => {
    if (!draftRef) return
    draftRef.current.outcome = outcome
    draftRef.current.betType = betTypeSetting
    // A limit order has its own amount: see onAmountChange below.
    if (betTypeSetting === 'Market') draftRef.current.amount = betAmount
  }, [outcome, betTypeSetting, betAmount])

  // State for prefilled limit order from order book click
  const [prefillLimitOrder, setPrefillLimitOrder] = useState<{
    outcome: 'YES' | 'NO'
    limitProb: number
    amount: number
    timestamp: number // unique identifier for each click
  } | null>(null)
  const matchingPrefillOrder =
    prefillLimitOrder?.outcome === outcome ? prefillLimitOrder : null

  // Handle order book click to prefill limit order
  const handleOrderClick = useEvent((clickedOrder: OrderClickData) => {
    const fillParams = calculateOrderFillParams(clickedOrder)
    // The versus order book quotes the main answer. Mirror the outcome when
    // this ticket buys the other answer (e.g. a candidate opened from the map).
    const outcome =
      versusSide(contract, {
        answerId: multiProps?.answerToBuy.id,
        outcome: fillParams.outcome,
      })?.sideOutcome ?? fillParams.outcome
    // The limit order panel's probability input is the price of the side
    // being bought when the sides are named, so mirror the NO side's price.
    const limitProb = showsSideProb
      ? versusSideProb(fillParams.outcome, fillParams.limitProb)
      : fillParams.limitProb
    setPrefillLimitOrder({
      ...fillParams,
      outcome,
      limitProb,
      timestamp: Date.now(),
    })
    setOutcome(outcome)
    setBetTypeSetting('Limit')
    if (compact) {
      // The book stays open below; bring the prefilled ticket back into view.
      requestAnimationFrame(() => {
        const form = tradeFormRef.current
        form?.firstElementChild?.scrollIntoView({
          block: 'nearest',
          behavior: 'smooth',
        })
        if (!isIOS() && !isAndroid())
          form?.querySelector('input')?.focus({ preventScroll: true })
      })
    }
    toast('Expiration set to immediate', { icon: '⏱️' })
  })

  useEffect(() => {
    if (!isIOS() && !isAndroid()) {
      focusAmountInput()
    }
  }, [])

  function onBetChange(newAmount: number | undefined) {
    setBetAmount(newAmount)
    // Cancel dismiss timer if user is still interacting with the bet panel
    cancelDismissTimerFn()
  }

  const isUnmounted = useRef(false)
  useEffect(() => {
    isUnmounted.current = false
    return () => {
      isUnmounted.current = true
    }
  }, [])

  // Closes the window this panel is in, a few seconds after a trade. Not if the
  // user has gone on to a limit order, or closed the window before the trade
  // was answered: the same window may be open again by then, for the next trade.
  const callOnBuySuccess = useEvent(() => {
    if (
      onBuySuccess &&
      !isSharing &&
      !isUnmounted.current &&
      betTypeSetting === 'Market'
    ) {
      onBuySuccess()
    }
  })

  const {
    amount: spentAmount,
    currentPayout,
    probAfter: newProbAfter,
    currentReturn,
    betDeps,
    limitProb,
    prob,
    calculationError,
  } = getLimitBetReturns(
    outcome ?? 'YES',
    betAmount ?? 0,
    unfilledBets,
    balanceByUserId,
    contract,
    multiProps,
    undefined,
    slippageProtection
  )
  // `prob` and `newProbAfter` are prices of `answerToBuy` (or of YES on a
  // binary market); show the price of the side being bought instead.
  const probBefore = showsSideProb
    ? versusSideProb(outcome ?? 'YES', prob)
    : prob
  const probAfter = showsSideProb
    ? versusSideProb(outcome ?? 'YES', newProbAfter)
    : newProbAfter

  useEffect(() => {
    if (calculationError) {
      setError(calculationError)
    }
  }, [calculationError, error])

  async function submitBet() {
    if (!user || !betAmount) return
    console.log('betDeps', betDeps)
    setError(undefined)
    setIsSubmitting(true)
    const toastId = slippageProtection
      ? toast.loading(`Placing ${TRADE_TERM.toLowerCase()}...`, {
          duration: 10000,
        })
      : undefined

    try {
      const expiresMillisAfter = 1000
      const bet = await api(
        'bet',
        removeUndefinedProps({
          outcome,
          amount: betAmount,
          contractId: contract.id,
          answerId: multiProps?.answerToBuy.id,
          replyToCommentId,
          deps: uniq(betDeps.map((b) => b.userId)),
          expiresMillisAfter: slippageProtection
            ? expiresMillisAfter
            : undefined,
          silent: slippageProtection,
          limitProb: slippageProtection ? limitProb : undefined,
        } as APIParams<'bet'>)
      )
      const fullBet: Bet = {
        ...(bet as CandidateBet<LimitBet>),
        id: bet.betId,
        userId: user.id,
      }
      // Partial fills have already traded too. Record the API confirmation
      // before waiting for expiry, since the dialog may close during that wait.
      recordBetPlaced(fullBet)
      if (bet.isFilled) {
        if (slippageProtection) {
          toast.success(
            `${formatMoney(bet.amount)}/${formatMoney(
              bet.orderAmount ?? 0
            )} filled for ${formatMoney(bet.shares)} payout`,
            {
              duration: 5000,
              id: toastId,
            }
          )
        }
        setSubmittedBet(null)
        setIsSubmitting(false)

        setLastBetDetails(fullBet)
        setIsSharing(false)
        // TODO: we could remove the timeout and just not dismiss the modal
        const timeoutId = setTimeout(() => {
          callOnBuySuccess()
        }, WAIT_TO_DISMISS)
        setDismissTimeoutRef(timeoutId)
        track(
          'bet',
          removeUndefinedProps({
            location,
            outcomeType: contract.outcomeType,
            token: contract.token,
            slug: contract.slug,
            contractId: contract.id,
            amount: betAmount,
            betGroupId: bet.betGroupId,
            betId: bet.betId,
            outcome,
            isLimitOrder: false,
            answerId: multiProps?.answerToBuy.id,
            feedReason,
            boosted: contract.boosted,
          })
        )
        // The server may have just incremented the streak; the user object
        // will reflect the new value within a beat. Defer past WAIT_TO_DISMISS
        // so the bet-success modal isn't fighting the OS review modal.
        if (
          (STREAK_MILESTONES as readonly number[]).includes(
            (user.currentBettingStreak ?? 0) + 1
          ) ||
          (STREAK_MILESTONES as readonly number[]).includes(
            user.currentBettingStreak ?? 0
          )
        ) {
          if (reviewNudgeTimeoutRef.current) {
            clearTimeout(reviewNudgeTimeoutRef.current)
          }
          reviewNudgeTimeoutRef.current = setTimeout(
            tryOfferReview,
            WAIT_TO_DISMISS + 500
          )
        }
      } else {
        if (!toastId) {
          console.error('No toastId')
          return
        }
        toast.loading(`Filling ${TRADE_TERM.toLowerCase()}...`, {
          duration: expiresMillisAfter + 100,
          id: toastId,
        })
        setSubmittedBet({
          ...(bet as CandidateBet<LimitBet>),
          userId: user.id,
          id: bet.betId,
          expired: false,
          toastId,
        })
        setTimeout(() => {
          setSubmittedBet((prev) => (prev ? { ...prev, expired: true } : null))
        }, expiresMillisAfter + 100)
      }
      setBetAmount(undefined)
    } catch (e) {
      if (e instanceof APIError) {
        const message = e.message.toString()
        if (message.includes('could not serialize access')) {
          setError(`Error placing ${TRADE_TERM} (could not serialize access)`)
          console.error(`Error placing ${TRADE_TERM}`, e)
        } else setError(message)
        toast.error(`Error submitting ${TRADE_TERM}`, { id: toastId })
      } else {
        console.error(e)
        setError(`Error placing ${TRADE_TERM}`)
        toast.error(`Error submitting ${TRADE_TERM}`, { id: toastId })
      }
      setIsSubmitting(false)
      setLastBetDetails(null)
    }
  }
  const [showLocationMonitor, setShowLocationMonitor] = useState(false)

  const { status: verificationStatus, message: verificationMessage } =
    getVerificationStatus(user, privateUser)

  const betDisabled =
    isSubmitting ||
    !betAmount ||
    outcome === undefined ||
    error === 'Insufficient balance' ||
    showLocationMonitor ||
    isCreatorBanned ||
    (isCashContract && verificationStatus !== 'success')

  const limits =
    contract.outcomeType === 'STONK'
      ? { max: MAX_STONK_PROB, min: MIN_STONK_PROB }
      : { max: MAX_CPMM_PROB, min: MIN_CPMM_PROB }
  const maxProb = limits.max
  const minProb = limits.min
  const probStayedSame = formatPercent(probAfter) === formatPercent(probBefore)
  const probChange = Math.abs(probAfter - probBefore)
  const currentReturnPercent = formatPercent(currentReturn)

  const displayedAfter = isPseudoNumeric
    ? formatLargeNumber(probAfter)
    : formatPercent(probAfter)

  const balance = isCashContract ? user?.cashBalance ?? 0 : user?.balance ?? 0

  const bankrollFraction = (betAmount ?? 0) / (balance ?? 1e9)

  // warnings
  const highBankrollSpend =
    (betAmount ?? 0) >= 100 && bankrollFraction >= 0.5 && bankrollFraction <= 1
  const highProbMove =
    (betAmount ?? 0) > 10 && probChange > 0.299 && bankrollFraction <= 1

  const warning = highBankrollSpend
    ? `You might not want to spend ${formatPercent(
        bankrollFraction
      )} of your balance on a single trade. \n\nCurrent balance: ${formatWithToken(
        {
          amount: balance,
          token: isCashContract ? 'CASH' : 'M$',
        }
      )}`
    : highProbMove
    ? `Are you sure you want to move the market to ${displayedAfter}?`
    : undefined

  // Keyed by side, so two sides that share a name still get a button each.
  const outcomeLabels = isStonk
    ? { YES: 'Buy', NO: 'Short' }
    : props.pseudonym
    ? {
        YES: props.pseudonym.YES.pseudonymName,
        NO: props.pseudonym.NO.pseudonymName,
      }
    : { YES: 'Yes', NO: 'No' }
  const choicesMap: Record<string, 'YES' | 'NO'> = {
    [outcomeLabels.YES]: 'YES',
    [outcomeLabels.NO]: 'NO',
  }

  const { pseudonymName: propPseudonymName, pseudonymColor } =
    props.pseudonym?.[outcome as 'YES' | 'NO'] ?? {}
  // Use custom text as pseudonym when user has it enabled
  const pseudonymName =
    propPseudonymName ??
    (outcome === 'YES' && customYesText ? customYesText : undefined) ??
    (outcome === 'NO' && customNoText ? customNoText : undefined)

  const shouldPromptVerification =
    isCashContract &&
    PROMPT_USER_VERIFICATION_MESSAGES.includes(verificationMessage)

  const betType = isStonk ? 'Market' : betTypeSetting
  const isMobile = useIsMobile()

  const handlePayoutEdited = useEvent(() => {
    if (
      !outcome ||
      !editablePayout ||
      isNaN(editablePayout) ||
      editablePayout <= 0
    ) {
      setIsEditingPayout(false)
      return
    }

    try {
      const amount = calculateCpmmAmountToBuyShares(
        contract,
        editablePayout,
        outcome,
        allUnfilledBets,
        balanceByUserId,
        multiProps?.answerToBuy
      )

      if (amount && isFinite(amount) && amount > 0) {
        setBetAmount(Math.round(amount * 100) / 100)
        setError(undefined) // Clear potential previous errors
      } else {
        toast.error('Could not calculate bet for that payout amount')
      }
    } catch (err) {
      console.error('Error calculating bet amount from shares:', err)
      toast.error('Error calculating bet amount')
    } finally {
      setIsEditingPayout(false)
    }
  })

  // Cancel dismiss timer function
  const cancelDismissTimerFn = useEvent(() => {
    if (dismissTimeoutRef) {
      clearTimeout(dismissTimeoutRef)
      setDismissTimeoutRef(null)
    }
  })

  // Clean up timeout on unmount
  useEffect(() => {
    return () => {
      if (dismissTimeoutRef) {
        clearTimeout(dismissTimeoutRef)
      }
    }
  }, [dismissTimeoutRef])

  // Set up the cancel function to be accessible from parent
  useEffect(() => {
    if (cancelDismissTimerRef) {
      cancelDismissTimerRef.current = cancelDismissTimerFn
    }
  }, [cancelDismissTimerRef, cancelDismissTimerFn])

  const betTypeControls = (
    <Row className="ml-auto shrink-0 items-center justify-end gap-2">
      {!isStonk && (
        <ChoicesToggleGroup
          currentChoice={betType}
          color="gray"
          choicesMap={{
            Quick: 'Market',
            Limit: 'Limit',
          }}
          setChoice={(val) => setBetTypeSetting(val as 'Market' | 'Limit')}
        />
      )}
      {onClose && (
        <Button
          color="gray-white"
          size="sm"
          onClick={onClose}
          className="-mr-2"
          aria-label="Close betting panel"
        >
          <XIcon className="h-5 w-5" />
        </Button>
      )}
    </Row>
  )

  const orderBookBets = isBinaryMC
    ? unfilledBets
    : unfilledBets.filter((b) => b.answerId === multiProps?.answerToBuy?.id)
  const activeOrderCount = orderBookBets.filter(
    (b) => !b.silent && (!b.expiresAt || b.expiresAt > Date.now())
  ).length
  const orders = (
    <>
      {(compact || isMultiCpmm(contract)) && (
        <YourOrders
          className={compact ? 'mb-3' : 'mt-2 py-4'}
          contract={contract}
          bets={isBinaryMC ? allUnfilledBets : unfilledBetsMatchingAnswer}
        />
      )}
      {compact && activeOrderCount === 0 && (
        <p className="text-ink-500 py-4 text-center text-sm">
          No open orders yet.
        </p>
      )}
      <OrderBookPanel
        contract={contract}
        limitBets={orderBookBets}
        answer={multiProps?.answerToBuy}
        // Versus columns always refer to the main answer, even when the
        // ticket itself is for the other answer. Use the market's side names.
        pseudonym={isBinaryMC ? getPseudonym(contract) : props.pseudonym}
        onOrderClick={handleOrderClick}
      />
    </>
  )

  return (
    <>
      <TradePanelLayout
        className={className}
        compact={compact}
        showOrders={compact && showOrders}
        revealOrders={revealOrders}
        ordersId={ordersId}
        header={typeof children === 'function' ? children(outcome) : children}
        orders={orders}
        tradeFormRef={tradeFormRef}
      >
        <Row
          className={clsx(
            'mb-2 items-center justify-between gap-x-2 gap-y-1',
            !compact && 'mt-2 flex-wrap'
          )}
        >
          {compact && props.pseudonym ? (
            // Looks like the light-green/light-red ChoicesToggleGroup below,
            // but keyed by side, so sides sharing a name still get two buttons.
            <Row
              className="min-w-0 rounded-lg p-1 text-sm"
              role="group"
              aria-label="Choose an outcome"
            >
              {(['YES', 'NO'] as const).map((side) => (
                <button
                  key={side}
                  type="button"
                  title={outcomeLabels[side]}
                  aria-pressed={outcome === side}
                  onClick={() => {
                    setOutcome(side)
                    cancelDismissTimerFn()
                  }}
                  className={clsx(
                    'ring-primary-500 text-ink-900 my-0.5 min-w-0 rounded-md py-2 outline-none transition-all focus-visible:ring-2',
                    outcomeLabels.YES === 'YES'
                      ? 'px-4'
                      : 'px-2 text-xs sm:px-4 sm:text-sm',
                    outcome === side
                      ? clsx(
                          'shadow',
                          side === 'YES'
                            ? 'bg-teal-500/20'
                            : 'bg-scarlet-500/20'
                        )
                      : 'hover:bg-canvas-50/70'
                  )}
                >
                  <span className="line-clamp-2">{outcomeLabels[side]}</span>
                </button>
              ))}
            </Row>
          ) : (
            outcomeControl ?? (
              <Row
                className={clsx(
                  'gap-1',
                  (isBinaryMC || propPseudonymName) &&
                    !props.alwaysShowOutcomeSwitcher &&
                    'invisible'
                )}
              >
                <ChoicesToggleGroup
                  currentChoice={outcome}
                  color={outcome === 'YES' ? 'light-green' : 'light-red'}
                  choicesMap={choicesMap}
                  toggleClassName={
                    props.pseudonym
                      ? 'px-2 text-xs sm:px-4 sm:text-sm'
                      : undefined
                  }
                  setChoice={(outcome) => {
                    setOutcome(outcome as 'YES' | 'NO')
                    // Cancel dismiss timer if user is switching outcomes
                    cancelDismissTimerFn()
                  }}
                />
              </Row>
            )
          )}
          {betTypeControls}
        </Row>
        {betType === 'Market' ? (
          <>
            <Row
              className={clsx('text-ink-600 mb-2 items-center justify-between')}
            >
              <div className="space-x-3">{capitalize(TRADE_TERM)} amount</div>
            </Row>

            <Row
              className={clsx('mb-2 flex-wrap items-center gap-x-8 gap-y-4')}
            >
              <BuyAmountInput
                compact={compact}
                parentClassName="max-w-full"
                amount={betAmount}
                onChange={onBetChange}
                error={error}
                setError={setError}
                disabled={isSubmitting}
                inputRef={inputRef}
                showSlider={true}
                token={isCashContract ? 'CASH' : 'M$'}
                sliderColor={pseudonymColor}
                disregardUserBalance={shouldPromptVerification}
                quickButtonAmountSize={quickAddButtonSize}
              />

              <Col className="w-full gap-1">
                <Row className="w-full items-baseline justify-between sm:justify-start">
                  <span className="text-ink-600 mr-2 min-w-[120px] whitespace-nowrap">
                    {isPseudoNumeric
                      ? 'Estimated value'
                      : isStonk
                      ? 'New stock price'
                      : 'New probability'}
                  </span>
                  <Row className="items-baseline gap-1">
                    <span className="text-lg font-semibold">
                      {getFormattedMappedValue(
                        contract,
                        probStayedSame ? probBefore : probAfter
                      )}
                    </span>
                    {!probStayedSame && !isPseudoNumeric && (
                      <>
                        <span className={clsx('ml-1', 'text-ink-600')}>
                          {outcome !== 'NO' || showsSideProb ? '↑' : '↓'}
                          {getFormattedMappedValue(
                            contract,
                            Math.abs(probAfter - probBefore)
                          )}
                          {floatingEqual(probAfter, maxProb)
                            ? ' (max)'
                            : floatingEqual(probAfter, minProb)
                            ? ' (max)'
                            : ''}
                        </span>

                        <button
                          aria-label="Slippage protection"
                          aria-pressed={slippageProtection}
                          onClick={() => {
                            toast.success(
                              `Slippage protection on ${
                                isCashContract ? 'cash' : 'mana'
                              } questions ${
                                !slippageProtection ? 'enabled' : 'disabled'
                              }!`
                            )
                            if (isCashContract) {
                              setCashSlippageProtection(!cashSlippageProtection)
                            } else {
                              setManaSlippageProtection(!manaSlippageProtection)
                            }
                          }}
                          className="self-center"
                        >
                          <Tooltip
                            autoHideDuration={isMobile ? 3000 : undefined}
                            text={
                              slippageProtection
                                ? `Your trades won't move the question probability more than 10 percentage points from displayed probability.`
                                : `Slippage protection on ${
                                    isCashContract ? 'cash' : 'mana'
                                  } questions is off.`
                            }
                          >
                            {slippageProtection ? (
                              <LockClosedIcon className="h-4 w-4 text-indigo-300 hover:text-indigo-400" />
                            ) : (
                              <LockOpenIcon className="text-ink-500 hover:text-ink-600 h-4 w-4" />
                            )}
                          </Tooltip>
                        </button>
                      </>
                    )}
                  </Row>
                </Row>
                <Row className="min-w-[128px] items-baseline justify-between sm:justify-start">
                  <div className="text-ink-600 mr-2 min-w-[120px] flex-nowrap whitespace-nowrap">
                    {isPseudoNumeric || isStonk ? 'Shares' : <>To win</>}
                  </div>
                  <Row className="items-baseline">
                    <span className="mr-1 whitespace-nowrap text-lg">
                      {isStonk ? (
                        getStonkDisplayShares(contract, currentPayout, 2)
                      ) : isPseudoNumeric ? (
                        Math.floor(currentPayout)
                      ) : (
                        <>
                          {isEditingPayout ? (
                            <AmountInput
                              inputClassName="w-32"
                              onBlur={handlePayoutEdited}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  handlePayoutEdited()
                                } else if (e.key === 'Escape') {
                                  // Don't also close the dialog this panel can be in.
                                  e.preventDefault()
                                  setIsEditingPayout(false)
                                }
                              }}
                              // Focus follows the click on the payout.
                              // eslint-disable-next-line jsx-a11y/no-autofocus
                              autoFocus
                              min={1}
                              step={1}
                              amount={editablePayout}
                              onChangeAmount={setEditablePayout}
                            />
                          ) : (
                            <button
                              type="button"
                              aria-label="Edit payout"
                              className="cursor-pointer hover:underline"
                              onClick={() => {
                                setEditablePayout(Math.floor(currentPayout))
                                setIsEditingPayout(true)
                              }}
                            >
                              {formatWithToken({
                                amount: currentPayout,
                                token: 'M$',
                              })}
                            </button>
                          )}
                        </>
                      )}
                    </span>
                    <span className="text-teal-700">
                      {isStonk || isPseudoNumeric
                        ? ''
                        : ' +' + currentReturnPercent}
                    </span>
                  </Row>
                </Row>
              </Col>
            </Row>
            {betAmount !== undefined &&
              betAmount - spentAmount >= 1 &&
              !calculationError && (
                <div className="text-ink-600 mb-2 text-sm">
                  Only{' '}
                  <MoneyDisplay
                    amount={spentAmount}
                    isCashContract={isCashContract}
                  />{' '}
                  will be spent: a quick {TRADE_TERM} stops at{' '}
                  {getFormattedMappedValue(contract, probAfter)}.
                </div>
              )}
          </>
        ) : (
          <>
            <LimitOrderPanel
              onBetPlaced={recordBetPlaced}
              location={location}
              compact={compact}
              betAmount={matchingPrefillOrder?.amount ?? betAmount}
              contract={contract}
              multiProps={multiProps}
              user={user}
              unfilledBets={unfilledBets}
              balanceByUserId={balanceByUserId}
              outcome={outcome}
              pseudonym={props.pseudonym}
              initialProb={matchingPrefillOrder?.limitProb}
              expiration={matchingPrefillOrder ? 1 : undefined}
              prefillTimestamp={matchingPrefillOrder?.timestamp}
              onAmountChange={(amount) => {
                if (draftRef) draftRef.current.amount = amount
              }}
              inputRef={inputRef}
            />
          </>
        )}

        {betType !== 'Limit' && (
          <Col className="gap-2">
            {user ? (
              shouldPromptVerification ? (
                <span className="text-error">
                  New sweepstakes signups disabled{' '}
                </span>
              ) : (
                <>
                  <LocationMonitor
                    contract={contract}
                    user={user}
                    setShowPanel={setShowLocationMonitor}
                    showPanel={showLocationMonitor}
                  />
                  {isCashContract && verificationStatus !== 'success' && (
                    <div className="text-error">{verificationMessage}</div>
                  )}
                  <WarningConfirmationButton
                    marketType="binary"
                    amount={betAmount}
                    warning={warning}
                    userOptedOutOfWarning={user.optOutBetWarnings}
                    onSubmit={submitBet}
                    ButtonClassName={clsx('flex-grow')}
                    actionLabelClassName={'line-clamp-1'}
                    isSubmitting={isSubmitting}
                    disabled={betDisabled}
                    size="xl"
                    color={
                      // The compact ticket keeps the site's Yes=green, No=red,
                      // whatever the answers' own colors.
                      compact
                        ? outcome === 'NO'
                          ? 'red'
                          : 'green'
                        : pseudonymColor ??
                          binaryMCColors?.[outcome == 'YES' ? 0 : 1] ??
                          (outcome === 'NO' ? 'red' : 'green')
                    }
                    actionLabel={
                      betDisabled && !outcome ? (
                        `Select ${formatOutcomeLabel(
                          contract,
                          'YES'
                        )} or ${formatOutcomeLabel(contract, 'NO')}`
                      ) : isStonk ? (
                        <span>
                          {formatOutcomeLabel(contract, outcome, pseudonymName)}{' '}
                          <MoneyDisplay
                            amount={betAmount ?? 0}
                            isCashContract={isCashContract}
                          />
                        </span>
                      ) : (
                        <span>
                          {customYesText || customNoText ? '' : 'Buy '}
                          {binaryMCOutcomeLabel ??
                            formatOutcomeLabel(
                              contract,
                              outcome,
                              pseudonymName
                            )}{' '}
                          to win{' '}
                          <MoneyDisplay
                            amount={currentPayout}
                            isCashContract={isCashContract}
                          />
                        </span>
                      )
                    }
                    inModal={compact || !!onClose}
                  />
                </>
              )
            ) : (
              <Button
                color={outcome === 'NO' ? 'red' : 'green'}
                size="xl"
                onClick={withTracking(firebaseLogin, 'login from bet panel', {
                  token: contract.token,
                })}
                className="mb-2 flex-grow"
              >
                Sign up to {TRADE_TERM}
              </Button>
            )}
          </Col>
        )}
        <LiveRegion
          message={lastBetDetails && !isSubmitting ? 'Trade placed' : undefined}
        />
        {lastBetDetails && betType === 'Market' && (
          <Row className="bg-canvas-50 border-ink-200 mt-2 items-center justify-between rounded-lg border px-3 py-2">
            <Row className="items-center gap-2">
              <div className="flex h-6 w-6 items-center justify-center rounded-full bg-teal-500/10">
                <svg
                  className="h-3.5 w-3.5 text-teal-600"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2.5}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M5 13l4 4L19 7"
                  />
                </svg>
              </div>
              <span className="text-ink-600 text-sm">
                {isSubmitting ? 'Placing trade...' : 'Trade placed'}
              </span>
            </Row>
            <button
              className="text-primary-600 hover:text-primary-700 flex items-center gap-1.5 text-sm font-medium transition-colors"
              onClick={() => setIsSharing(true)}
            >
              <LuShare className="h-4 w-4" aria-hidden />
              Share
            </button>
          </Row>
        )}

        {lastBetDetails && isSharing && user && (
          <ShareBetModal
            open={isSharing}
            setOpen={setIsSharing}
            questionText={contract.question}
            outcome={
              isBinaryMC
                ? 'YES'
                : formatOutcomeLabel(
                    contract,
                    lastBetDetails.outcome as 'YES' | 'NO'
                  )
            }
            answer={
              versusSide(contract, lastBetDetails)?.answer.text ??
              multiProps?.answerToBuy.text
            }
            avgPrice={formatPercent(
              getBetSharePrice(
                contract,
                lastBetDetails,
                isBinaryMC ? 'limit' : 'average'
              )
            )}
            betAmount={lastBetDetails.amount}
            winAmount={lastBetDetails.shares}
            bettor={{
              id: user.id,
              name: user.name,
              username: user.username,
              avatarUrl: user.avatarUrl,
            }}
            isLimitBet={lastBetDetails.limitProb !== undefined}
            orderAmount={lastBetDetails.orderAmount}
          />
        )}

        {(user || compact) && (
          <Row
            className={clsx(
              // Compact rows wrap on narrow screens, keeping the toggle right.
              compact
                ? 'mt-2 flex-wrap items-center gap-y-1'
                : 'mt-5 items-start',
              'justify-between gap-x-2 text-sm'
            )}
          >
            {user ? (
              <Row className={''}>
                <span className={clsx('text-ink-600 mr-1 whitespace-nowrap ')}>
                  Your mana balance
                </span>
                <span className="text-ink-600 font-semibold">
                  <MoneyDisplay
                    amount={balance}
                    isCashContract={isCashContract}
                  />
                </span>
              </Row>
            ) : (
              <span />
            )}
            {/* Where the inline panel's book would be: expands it below. */}
            {compact && (
              <button
                type="button"
                aria-expanded={showOrders}
                aria-controls={ordersId}
                onClick={() => {
                  if (!showOrders) setRevealOrders((n) => n + 1)
                  setShowOrders(!showOrders)
                }}
                className="text-primary-700 hover:bg-primary-50 -mr-2 ml-auto flex shrink-0 items-center gap-1 rounded-md px-2 py-1 font-medium"
              >
                Order book ({activeOrderCount})
                <ChevronDownIcon
                  className={clsx(
                    'h-4 w-4 transition-transform',
                    showOrders && 'rotate-180'
                  )}
                  aria-hidden
                />
              </button>
            )}
          </Row>
        )}
      </TradePanelLayout>
    </>
  )
}

export const QuickBetAmountsRow = (props: {
  onAmountChange: (amount: number) => void
  betAmount: number | undefined
  className?: string
}) => {
  const { onAmountChange, betAmount, className } = props
  const QUICK_BET_AMOUNTS = [10, 25, 100]
  return (
    <Row className={clsx('mb-2 items-center space-x-3', className)}>
      <div className="text-ink-600">Amount</div>
      <ChoicesToggleGroup
        currentChoice={
          QUICK_BET_AMOUNTS.includes(betAmount ?? 0) ? betAmount : undefined
        }
        choicesMap={QUICK_BET_AMOUNTS.reduce<{
          [key: number]: number
        }>((map, amount) => {
          map[amount] = amount
          return map
        }, {})}
        setChoice={(amount) => {
          if (typeof amount === 'number') {
            onAmountChange(amount)
          }
        }}
      />
    </Row>
  )
}
