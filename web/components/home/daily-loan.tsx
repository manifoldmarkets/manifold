import { useState, useCallback } from 'react'
import { clearAPIGetterCache } from 'client-common/hooks/use-api-getter'
import { removePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { User } from 'common/user'
import { canTakeLoans } from 'common/loans'
import { LoansModal } from 'web/components/profile/loans-modal'
import dayjs from 'dayjs'
import timezone from 'dayjs/plugin/timezone'
import utc from 'dayjs/plugin/utc'
import { Tooltip } from 'web/components/widgets/tooltip'
import { Button } from 'web/components/buttons/button'
import clsx from 'clsx'
import { dailyStatsClass } from 'web/components/home/daily-stats'
import { Row } from 'web/components/layout/row'
import { GiOpenChest, GiTwoCoins } from 'react-icons/gi'
import { TRADE_TERM } from 'common/envs/constants'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { LOAN_CHEST_AGE_MS } from 'common/learn-steps'
import { useIsMobile } from 'web/hooks/use-is-mobile'
import { api } from 'web/lib/api/api'
import { formatMoney } from 'common/util/format'
import toast from 'react-hot-toast'
import { useDailyFreeLoan } from 'web/hooks/use-daily-free-loan'
import { DailyFreeLoanModal } from './daily-free-loan-modal'
import { VerificationRequiredModal } from 'web/components/modals/verification-required-modal'

dayjs.extend(utc)
dayjs.extend(timezone)

export function DailyLoan(props: {
  user: User
  refreshPortfolio?: () => void
  showChest?: boolean
  className?: string
}) {
  const { user, showChest = true, refreshPortfolio, className } = props

  const [showLoansModal, setShowLoansModal] = useState(false)
  const [showFreeLoanModal, setShowFreeLoanModal] = useState(false)
  const [showVerificationModal, setShowVerificationModal] = useState(false)
  const [isClaiming, setIsClaiming] = useState(false)

  // Loans are open to unverified users too. Only admin-flagged accounts
  // ('requires_verification') are held back, and for those the verification
  // modal's isFlagged copy is the right prompt.
  const userCanTakeLoans = canTakeLoans(user)

  // Get free loan availability
  const {
    data: freeLoanData,
    refreshFresh: refreshFreeLoan,
    loading: freeLoanLoading,
    justClaimed,
    setJustClaimed,
  } = useDailyFreeLoan(user.id)
  const canClaimFreeLoan = freeLoanData?.canClaim ?? false
  const freeLoanAmount = freeLoanData?.available ?? 0

  // Also check margin loan availability
  const { data: loanData, loading: loanLoading } = useAPIGetter(
    'get-next-loan-amount',
    {
      userId: user.id,
    }
  )
  // The same limits as the loan modal's
  const marginLoanAvailable = loanData
    ? Math.min(
        loanData.available,
        loanData.availableToday,
        loanData.marginLoanCapacity ?? Infinity
      )
    : 0
  const hasAnyLoanAvailable = marginLoanAvailable >= 1 || canClaimFreeLoan

  // Still loading data
  const isLoading = freeLoanLoading || loanLoading

  const isMobile = useIsMobile()

  const handleClaimFreeLoan = useCallback(async () => {
    if (!canClaimFreeLoan || isClaiming || justClaimed) return

    setIsClaiming(true)
    setJustClaimed(true) // Immediately show open chest
    try {
      const result = await api('claim-free-loan', {})
      if (result.success) {
        toast.success(`Claimed ${formatMoney(result.amount)} daily free loan!`)
        refreshFreeLoan()
        refreshPortfolio?.()
      } else {
        setJustClaimed(false) // Revert if failed
      }
    } catch (error: any) {
      toast.error(error?.message || 'Failed to claim free loan')
      setJustClaimed(false) // Revert on error
    } finally {
      setIsClaiming(false)
    }
  }, [
    canClaimFreeLoan,
    isClaiming,
    justClaimed,
    refreshFreeLoan,
    refreshPortfolio,
  ])

  const handleChestClick = useCallback(() => {
    // Flagged accounts must clear review before borrowing.
    if (!userCanTakeLoans) {
      setShowVerificationModal(true)
      return
    }

    if (canClaimFreeLoan && !isClaiming && !justClaimed) {
      // Golden chest - auto claim
      handleClaimFreeLoan()
    } else {
      // Brown chest - open daily free loan modal
      // What was owed when it was last open may have been paid back since.
      clearAPIGetterCache('get-total-loan-amount')
      removePersistentInMemoryState('get-total-loan-amount')
      setShowFreeLoanModal(true)
    }
  }, [
    canClaimFreeLoan,
    isClaiming,
    justClaimed,
    handleClaimFreeLoan,
    userCanTakeLoans,
  ])

  const createdRecently = user.createdTime > Date.now() - LOAN_CHEST_AGE_MS
  if (createdRecently) {
    return null
  }

  // Determine eligibility state
  const alreadyClaimedToday = (freeLoanData?.todaysFreeLoan ?? 0) > 0
  const atMaxLoanLimit =
    freeLoanData &&
    freeLoanData.totalLoan >= freeLoanData.maxLoan &&
    freeLoanData.maxLoan > 0
  const hasNoEligiblePositions =
    freeLoanData && !alreadyClaimedToday && !atMaxLoanLimit && !canClaimFreeLoan
  // Perps don't back loans, so a perp-only portfolio reads as "no positions".
  const onlyPerpPositions =
    hasNoEligiblePositions && (freeLoanData?.perpValueExcluded ?? 0) >= 1

  // Ineligible = at max limit OR no eligible positions (but NOT if already claimed)
  const isIneligible = atMaxLoanLimit || hasNoEligiblePositions
  // Disabled = no eligible positions (can't even repay if nothing invested).
  // Perp-only holders stay clickable so the modal can explain why perps don't
  // count — the tooltip alone isn't shown on mobile.
  const isButtonDisabled = hasNoEligiblePositions && !onlyPerpPositions

  const getTooltipText = () => {
    if (isLoading) return 'Loading...'
    if (canClaimFreeLoan && freeLoanAmount >= 1) {
      return `Claim ${formatMoney(freeLoanAmount)} daily free loan!`
    }
    if (alreadyClaimedToday) {
      return 'Daily loan already claimed'
    }
    if (atMaxLoanLimit) {
      return 'At maximum loan limit'
    }
    if (onlyPerpPositions) {
      return "Perps don't earn daily loans — trade a market to start earning"
    }
    if (hasNoEligiblePositions) {
      return 'Invest more to earn daily loan'
    }
    return 'View your loans'
  }

  if (showChest) {
    const isGolden = !justClaimed && canClaimFreeLoan && freeLoanAmount >= 1
    const tooltipText = isMobile ? undefined : getTooltipText()

    return (
      <>
        <Tooltip text={tooltipText} placement={'bottom'}>
          <button
            onClick={isButtonDisabled ? undefined : handleChestClick}
            disabled={isClaiming || isButtonDisabled}
            className={clsx(
              className,
              'items-center',
              dailyStatsClass,
              !isButtonDisabled && 'hover:bg-canvas-100',
              isClaiming && 'cursor-wait opacity-50',
              isIneligible && 'opacity-50',
              isButtonDisabled && 'cursor-not-allowed'
            )}
          >
            <Row
              className={clsx(
                'items-center justify-center whitespace-nowrap px-1'
              )}
            >
              {isGolden ? (
                <GiTwoCoins className="h-6 w-6 text-amber-500" />
              ) : (
                <GiOpenChest className="h-6 w-6 text-amber-700" />
              )}
            </Row>
            <div className="text-ink-600 text-xs">Loan</div>
          </button>
        </Tooltip>
        {showFreeLoanModal && (
          <DailyFreeLoanModal
            isOpen={showFreeLoanModal}
            setOpen={setShowFreeLoanModal}
            user={user}
          />
        )}
        {showVerificationModal && (
          <VerificationRequiredModal
            open={showVerificationModal}
            setOpen={setShowVerificationModal}
            user={user}
            action="claim free loan"
          />
        )}
      </>
    )
  }

  // Non-chest button version (for portfolio page, etc.)
  return (
    <>
      <Tooltip
        text={
          isMobile
            ? undefined
            : !hasAnyLoanAvailable
            ? 'Not eligible for loan'
            : `Request a loan on your ${TRADE_TERM}s`
        }
        placement={'top'}
      >
        <Button
          className={className}
          color={'indigo-outline'}
          size={'md'}
          onClick={(e) => {
            e.stopPropagation()
            setShowLoansModal(true)
          }}
        >
          Loans
        </Button>
      </Tooltip>
      {showLoansModal && (
        <LoansModal
          isOpen={showLoansModal}
          user={user}
          setOpen={setShowLoansModal}
          refreshPortfolio={refreshPortfolio}
        />
      )}
    </>
  )
}
