import { useState, useEffect } from 'react'
import { Modal } from 'web/components/layout/modal'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { User } from 'common/user'
import clsx from 'clsx'
import {
  LOAN_DAILY_INTEREST_RATE,
  DAILY_LOAN_NET_WORTH_PERCENT,
} from 'common/loans'
import { useIsEligibleForLoans } from 'web/hooks/use-is-eligible-for-loans'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { formatMoney, formatPercent } from 'common/util/format'
import { api } from 'web/lib/api/api'
import { toast } from 'react-hot-toast'
import { track } from 'web/lib/service/analytics'
import { Button } from 'web/components/buttons/button'
import { BuyAmountInput } from 'web/components/widgets/amount-input'
import {
  LARGE_SLIDER_VALUES,
  SMALL_SLIDER_VALUES,
  LARGE_SLIDER_VALUE_LABELS,
  SMALL_SLIDER_VALUE_LABELS,
} from 'web/components/bet/bet-slider'
import { Slider } from 'web/components/widgets/slider'
import { formatWithToken } from 'common/util/format'
import { PayBackLoanForm } from 'web/components/bet/pay-back-loan-form'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { Tooltip } from 'web/components/widgets/tooltip'
import Link from 'next/link'

const PERP_EQUITY_TOOLTIP =
  "Perps are already leveraged and can be liquidated to zero, so they don't back loans. Your portfolio value elsewhere on the site still counts them."

export function LoansModal(props: {
  user: User
  isOpen: boolean
  setOpen: (open: boolean) => void
  refreshPortfolio?: () => void
}) {
  const { isOpen, user, setOpen, refreshPortfolio } = props
  const [loaning, setLoaning] = useState(false)
  const [quickLoanLoading, setQuickLoanLoading] = useState<number | null>(null)
  const [loanAmount, setLoanAmount] = useState<number | undefined>()
  // Whether the amount was picked as "the max" rather than as an exact figure.
  const [wantsMax, setWantsMax] = useState(false)
  const [requestLoanError, setRequestLoanError] = useState<string | undefined>()
  const { latestPortfolio } = useIsEligibleForLoans(user.id)
  // Refreshed past the endpoint's 1-second HTTP cache: right after a loan or
  // a refusal, the cached figures are the ones that just went out of date.
  const {
    data: loanData,
    loading: loanDataLoading,
    refreshFresh: refreshLoanDataFresh,
  } = useAPIGetter('get-next-loan-amount', { userId: user.id })
  // Amount and borrow controls wait for any read of the limits in flight, so
  // nothing is picked or sent against figures that are about to change.
  const controlsLocked = loaning || loanDataLoading
  const { data: totalLoanData, refresh: refetchTotalLoan } = useAPIGetter(
    'get-total-loan-amount',
    {}
  )

  const maxGeneralLoan = loanData?.maxGeneralLoan ?? 0
  const availableGeneralLoan = loanData?.available ?? 0
  const dailyLimit = loanData?.dailyLimit ?? 0
  const availableToday = loanData?.availableToday ?? 0
  const hasOutstandingLoan = (latestPortfolio?.loanTotal ?? 0) > 0
  const hasMarginLoanAccess = loanData?.hasMarginLoanAccess ?? false
  // Margin loans only go on eligible positions, each up to a share of its
  // value, so their room can run out before the limits above.
  const marginLoanCapacity = loanData?.marginLoanCapacity ?? Infinity
  const maxPositionLoanToValue = loanData?.maxPositionLoanToValue
  // Perps don't back loans, so the equity here is lower than the portfolio
  // value shown elsewhere. Call the difference out rather than let it look
  // like a bug.
  const perpValueExcluded = loanData?.perpValueExcluded ?? 0

  const requestLoan = async (
    amountOverride?: number,
    closeOnSuccess?: boolean,
    isQuickLoan?: number
  ) => {
    // Whole mana only. Checked after rounding, so an amount under M$1 is
    // stopped here instead of going to the server as 0.
    let amountToRequest = Math.floor(amountOverride ?? loanAmount ?? 0)
    if (!(amountToRequest > 0)) {
      toast.error('Please enter a valid loan amount')
      return
    }

    // When the max was picked, ask for the actual max and let the server cut
    // it to the live limit. The max here was fetched earlier, and equity
    // moves with every price change, so it's often a fraction over by now.
    // An exact pick, or a quick loan button, gets exactly its amount or fails.
    const atMax =
      !isQuickLoan &&
      wantsMax &&
      requestLoanMax > 0 &&
      amountToRequest === requestLoanMax
    if (atMax) amountToRequest = requestLoanMaxActual

    setLoaning(true)
    if (isQuickLoan) {
      // Show the button's amount in the box, as an exact pick
      setLoanAmount(amountToRequest)
      setWantsMax(false)
      setQuickLoanLoading(isQuickLoan)
    }
    try {
      const res = await api('request-loan', {
        amount: amountToRequest,
        clampToLimit: atMax,
      })
      if (res) {
        toast.success(`Loan received! You borrowed ${formatMoney(res.amount)}`)
        setLoanAmount(undefined)
        setWantsMax(false)
        refetchTotalLoan()
        if (closeOnSuccess) {
          setOpen(false)
        }
        track('request loan', {
          amount: res.amount,
        })
        // The new limits before the buttons come back on
        await refreshLoanDataFresh()
      }
    } catch (e: any) {
      console.error(e)
      toast.error(e.message || 'Error requesting loan')
      // The limits may have moved; show the current ones before the buttons
      // come back on.
      await refreshLoanDataFresh()
    } finally {
      setLoaning(false)
      setQuickLoanLoading(null)
      if (refreshPortfolio) {
        setTimeout(refreshPortfolio, 1000)
      }
    }
  }

  useEffect(() => {
    if (isOpen && !user.hasSeenLoanModal)
      api('me/update', { hasSeenLoanModal: true })
  }, [isOpen, user.hasSeenLoanModal])

  // Store actual max (before rounding) for use in API calls and validation
  const requestLoanMaxActual = Math.min(
    availableGeneralLoan,
    availableToday,
    marginLoanCapacity
  )
  const isCappedByPositions =
    marginLoanCapacity < Math.min(availableGeneralLoan, availableToday)
  // Round down for display/slider max
  const requestLoanMax = Math.floor(requestLoanMaxActual)

  // The hook keeps a successful read for the whole session, so without this a
  // reopened modal would show the figures from when it was first opened. A
  // first open has no earlier read, and the hook's own read is fresh enough.
  useEffect(() => {
    if (!isOpen) return
    if (loanData) refreshLoanDataFresh()
    if (totalLoanData) refetchTotalLoan()
  }, [isOpen])

  // Whole mana, clamped to the max shown. Picking the max (or more) on the
  // slider or in the box asks for the max; any other pick is an exact amount.
  const selectLoanAmount = (amount: number | undefined) => {
    // The box's +/- buttons stay clickable while it is disabled
    if (controlsLocked) return
    const whole = Math.floor(amount ?? 0)
    if (!(whole > 0) || requestLoanMax <= 0) {
      setLoanAmount(undefined)
      setWantsMax(false)
      return
    }
    setWantsMax(whole >= requestLoanMax)
    setLoanAmount(Math.min(whole, requestLoanMax))
  }

  // Keep the selection in step when the limits move, e.g. on the refetch after
  // a failed request. A selection is never raised without the user: a max
  // pick follows the max down, and becomes an exact pick of its amount if the
  // max goes up. An exact pick that no longer fits is cleared to be picked
  // again, rather than resent or quietly turned into a different amount.
  useEffect(() => {
    if (!loanData || !loanAmount) return
    if (loanAmount <= requestLoanMax) {
      if (wantsMax && loanAmount < requestLoanMax) setWantsMax(false)
    } else if (wantsMax && requestLoanMax > 0) {
      setLoanAmount(requestLoanMax)
    } else {
      setLoanAmount(undefined)
      setWantsMax(false)
    }
  }, [requestLoanMax])

  // Create filtered slider values that respect the max (rounded down)
  // Ensures the rounded max is included as the last value
  const createFilteredSliderValues = (
    max: number,
    useSmallAmounts: boolean
  ) => {
    const baseValues = useSmallAmounts
      ? SMALL_SLIDER_VALUES
      : LARGE_SLIDER_VALUES
    const filtered = baseValues.filter((v) => v <= max)
    // Ensure the rounded max is included as the last value (if it's not already there)
    if (filtered.length === 0 || filtered[filtered.length - 1] !== max) {
      filtered.push(max)
    }
    return filtered
  }

  // Check if user has lots of money to determine slider size
  const hasLotsOfMoney =
    !!latestPortfolio &&
    latestPortfolio.balance + latestPortfolio.investmentValue > 10000

  // Create filtered slider values for request loan
  const requestLoanSliderValues =
    requestLoanMax > 0
      ? createFilteredSliderValues(requestLoanMax, !hasLotsOfMoney)
      : []

  // Get slider index for request loan
  const getRequestLoanSliderIndex = (amount: number | undefined) => {
    if (!amount || requestLoanSliderValues.length === 0) return 0
    // If amount is at or above the rounded max, show slider at max position
    if (amount >= requestLoanMax) {
      return requestLoanSliderValues.length - 1
    }
    return requestLoanSliderValues.findLastIndex((v) => amount >= v) || 0
  }

  // Create marks for slider (filtered labels)
  const createSliderMarks = (
    values: number[],
    labels: number[],
    token: 'M$' | 'CASH' = 'M$'
  ) => {
    return labels
      .filter((label) => label <= (values[values.length - 1] ?? 0))
      .map((label) => {
        const index = values.findIndex((v) => v === label)
        return {
          value: index !== -1 ? index : 0,
          label: formatWithToken({ amount: label, token, short: true }),
        }
      })
  }

  const requestLoanSliderMarks =
    requestLoanSliderValues.length > 0
      ? createSliderMarks(
          requestLoanSliderValues,
          hasLotsOfMoney ? LARGE_SLIDER_VALUE_LABELS : SMALL_SLIDER_VALUE_LABELS
        )
      : []

  return (
    <Modal open={isOpen} setOpen={setOpen} size="mdlg">
      <Col className="bg-canvas-0 text-ink-1000 max-h-[85vh] overflow-y-auto">
        {/* Header */}
        <Col className="border-ink-200 gap-3 border-b px-6 pb-4 pt-6">
          <Row className="items-center gap-3">
            <div className="text-4xl">🏦</div>
            <Col className="gap-0.5">
              <h2 className="text-ink-900 text-xl font-semibold">
                Margin loans
              </h2>
              <p className="text-ink-600 text-sm">
                Leverage your positions with loans
              </p>
            </Col>
          </Row>
        </Col>

        {/* Key Metrics */}
        <Row className="border-ink-100 gap-3 border-b px-6 py-4">
          <Col className="flex-1 gap-1">
            <span className="text-ink-500 text-xs font-medium uppercase tracking-wide">
              Available to borrow
            </span>
            <span className="text-primary-600 text-2xl font-semibold">
              {formatMoney(requestLoanMax)}
            </span>
            <span className="text-ink-500 text-xs">
              Daily limit: {formatMoney(dailyLimit)} • Total max:{' '}
              {formatMoney(maxGeneralLoan)}
              {isCappedByPositions && maxPositionLoanToValue !== undefined && (
                <>
                  <br />
                  Limited by your eligible positions: each can owe up to{' '}
                  {Math.round(maxPositionLoanToValue * 100)}% of its value
                </>
              )}
            </span>
          </Col>
          <Col className="border-ink-200 flex-1 gap-1 border-l pl-3">
            <span className="text-ink-500 text-xs font-medium uppercase tracking-wide">
              Total outstanding loan
            </span>
            <span className="text-ink-900 text-2xl font-semibold">
              {formatMoney(
                (loanData?.currentFreeLoan ?? 0) +
                  (loanData?.currentMarginLoan ?? 0)
              )}
            </span>
            <span className="text-ink-500 text-xs">
              Free: {formatMoney(loanData?.currentFreeLoan ?? 0)} • Margin:{' '}
              {formatMoney(loanData?.currentMarginLoan ?? 0)}
              {(() => {
                // totalOwed from get-total-loan-amount only includes margin
                // loan principal + interest (free loans are excluded), so
                // subtract only the margin principal to isolate interest.
                const marginPrincipal = loanData?.currentMarginLoan ?? 0
                const interest =
                  (totalLoanData?.totalOwed ?? marginPrincipal) -
                  marginPrincipal
                return interest > 0 ? (
                  <>
                    <br />
                    Incl. ~{formatMoney(interest)} accrued interest
                  </>
                ) : null
              })()}
            </span>
          </Col>
        </Row>

        {/* Quick Loans Section - only show if user has access */}
        {hasMarginLoanAccess && (
          <div className="border-ink-200 border-t px-6 py-4">
            <Col className="gap-3">
              <h3 className="text-ink-900 mb-1 text-sm font-semibold">
                One-click loans
              </h3>
              <Row className="flex-wrap gap-2">
                {[50, 100, 1000, 5000].map((quickAmount) => {
                  const isButtonLoading = quickLoanLoading === quickAmount
                  const isDisabled =
                    controlsLocked || quickAmount > requestLoanMaxActual

                  return (
                    <button
                      key={quickAmount}
                      disabled={isDisabled}
                      onClick={() => {
                        if (!isDisabled) {
                          requestLoan(quickAmount, true, quickAmount)
                        }
                      }}
                      className={clsx(
                        'group relative min-w-[80px] flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold',
                        'bg-gradient-to-br from-yellow-300 via-yellow-400 to-amber-500',
                        'dark:from-yellow-400 dark:via-yellow-500 dark:to-amber-600',
                        'text-yellow-900 shadow-lg shadow-yellow-500/30',
                        'border-2 border-yellow-500/50 dark:border-yellow-600/50',
                        'transition-all duration-200 ease-out',
                        'transform hover:scale-105 hover:border-yellow-400 hover:shadow-xl hover:shadow-yellow-500/50',
                        'dark:hover:border-yellow-500',
                        'active:scale-95 active:shadow-md active:brightness-95',
                        'disabled:transform-none disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:shadow-lg',
                        'overflow-hidden',
                        'before:pointer-events-none before:absolute before:inset-0 before:rounded-lg',
                        'before:bg-gradient-to-r before:from-transparent before:via-white/40 before:to-transparent',
                        'before:translate-x-[-200%] before:skew-x-12',
                        'hover:before:translate-x-[200%] hover:before:transition-transform hover:before:duration-1000 hover:before:ease-out',
                        isButtonLoading && 'pointer-events-none'
                      )}
                    >
                      <span
                        className={clsx(
                          'relative z-10 flex items-center justify-center gap-2',
                          isButtonLoading && 'opacity-0'
                        )}
                      >
                        {formatMoney(quickAmount)}
                      </span>
                      {isButtonLoading && (
                        <div className="absolute inset-0 flex items-center justify-center">
                          <LoadingIndicator
                            size="sm"
                            spinnerColor="border-yellow-900"
                          />
                        </div>
                      )}
                    </button>
                  )
                })}
              </Row>
            </Col>
          </div>
        )}

        {/* Information Section */}
        <Col className="gap-4 px-6 py-5">
          <Col className="gap-3">
            <h3 className="text-ink-900 text-sm font-semibold">How it works</h3>
            <Col className="text-ink-700 gap-3 text-sm">
              <div>
                <p className="text-ink-900 mb-1 font-medium">Loan limits</p>
                <p>
                  Daily limit is {formatPercent(DAILY_LOAN_NET_WORTH_PERCENT)}{' '}
                  of equity. Loans are distributed proportionally across your
                  unresolved positions.
                </p>
                <p className="mt-2">
                  Your current max total loan is{' '}
                  <span className="font-semibold">
                    {formatMoney(maxGeneralLoan)}
                  </span>
                  {loanData?.equity && loanData.equity > 0 && (
                    <>
                      , which is{' '}
                      {formatPercent(maxGeneralLoan / loanData.equity)} of your
                      equity ({Math.round(1 + maxGeneralLoan / loanData.equity)}
                      x leverage).
                      <br />
                      <span className="text-ink-500 text-xs">
                        Equity = Portfolio value (
                        {formatMoney(loanData.portfolioValue ?? 0)}) -
                        Outstanding loans (
                        {formatMoney(
                          (loanData?.currentFreeLoan ?? 0) +
                            (loanData?.currentMarginLoan ?? 0)
                        )}
                        )
                        {perpValueExcluded >= 1 && (
                          <>
                            <br />
                            Excludes{' '}
                            <Tooltip text={PERP_EQUITY_TOOLTIP}>
                              <span className="cursor-help underline decoration-dotted">
                                {formatMoney(perpValueExcluded)} in perps
                              </span>
                            </Tooltip>
                          </>
                        )}
                      </span>
                    </>
                  )}
                  {!(loanData?.equity && loanData.equity > 0) &&
                    perpValueExcluded >= 1 && (
                      <>
                        <br />
                        <span className="text-ink-500 text-xs">
                          Your{' '}
                          <Tooltip text={PERP_EQUITY_TOOLTIP}>
                            <span className="cursor-help underline decoration-dotted">
                              {formatMoney(perpValueExcluded)} in perps
                            </span>
                          </Tooltip>{' '}
                          doesn't count toward loan equity — hold a regular
                          position to borrow
                        </span>
                      </>
                    )}
                  .{' '}
                  {(() => {
                    const equity = loanData?.equity ?? 0
                    const leverage =
                      equity > 0 ? Math.round(1 + maxGeneralLoan / equity) : 0
                    const hasPremium = leverage >= 4
                    if (hasPremium) return null
                    if (hasMarginLoanAccess) {
                      return (
                        <>
                          Upgrade your membership at the{' '}
                          <Link
                            href="/shop"
                            className="text-primary-600 hover:underline"
                          >
                            shop
                          </Link>{' '}
                          to increase this limit (Pro: 3x leverage, Premium: 4x
                          leverage).
                        </>
                      )
                    }
                    return (
                      <>
                        Subscribe to a membership at the{' '}
                        <Link
                          href="/shop"
                          className="text-primary-600 hover:underline"
                        >
                          shop
                        </Link>{' '}
                        to unlock margin loans with higher limits (Pro: 3x
                        leverage, Premium: 4x leverage)
                      </>
                    )
                  })()}
                </p>
              </div>
              <div>
                <p className="text-ink-900 mb-1 font-medium">
                  Loan types & interest
                </p>
                <ul className="list-disc space-y-1 pl-4">
                  <li>
                    <span className="font-medium text-green-600">
                      Free loans
                    </span>
                    : Claimed daily via the golden chest. Interest-free forever!
                  </li>
                  <li>
                    <span className="font-medium text-amber-600">
                      Margin loans
                    </span>
                    : Requested here. {LOAN_DAILY_INTEREST_RATE * 100}% interest
                    per day.
                  </li>
                </ul>
                <p className="text-ink-500 mt-2 text-xs">
                  Repayments go to margin loans first (to stop interest), then
                  free loans. All loans are deducted when the question resolves.
                </p>
              </div>
            </Col>
          </Col>

          <div className="bg-ink-200 h-px" />
        </Col>

        {/* Loan Request Section - show upgrade prompt if no access */}
        <div className="border-ink-200 bg-canvas-50 border-t px-6 py-5">
          {hasMarginLoanAccess ? (
            <Col className="gap-4">
              <div>
                <h3 className="text-ink-900 mb-1 text-base font-semibold">
                  Request loan
                </h3>
                <p className="text-ink-600 text-xs">
                  Enter the amount you want to borrow. It will be distributed
                  proportionally across your positions.
                </p>
              </div>
              <Col className="gap-3">
                <BuyAmountInput
                  parentClassName="max-w-full"
                  amount={loanAmount ? Math.floor(loanAmount) : undefined}
                  onChange={selectLoanAmount}
                  error={requestLoanError}
                  setError={setRequestLoanError}
                  disabled={controlsLocked}
                  maximumAmount={requestLoanMax}
                  showSlider={false}
                  token="M$"
                  disregardUserBalance
                />
                {/* With one amount to choose there is nothing to slide. */}
                {requestLoanSliderValues.length > 1 && (
                  <Slider
                    className="mt-3"
                    min={0}
                    max={requestLoanSliderValues.length - 1}
                    amount={getRequestLoanSliderIndex(loanAmount)}
                    onChange={(index) =>
                      selectLoanAmount(requestLoanSliderValues[index])
                    }
                    step={1}
                    disabled={controlsLocked}
                    color="green"
                    marks={requestLoanSliderMarks}
                  />
                )}
                <Button
                  color="green"
                  size="xl"
                  loading={loaning}
                  disabled={controlsLocked || !loanAmount || loanAmount <= 0}
                  onClick={() => requestLoan()}
                  className="w-full"
                >
                  Request Loan
                </Button>
              </Col>
            </Col>
          ) : (
            <Col className="items-center gap-4 py-4 text-center">
              <div className="rounded-full bg-indigo-100 p-4 dark:bg-indigo-900/30">
                <span className="text-4xl">🔒</span>
              </div>
              <Col className="gap-2">
                <h3 className="text-ink-900 text-lg font-semibold">
                  Upgrade to unlock margin loans
                </h3>
                <p className="text-ink-600 max-w-sm text-sm">
                  Margin loans are available to all Manifold members. Upgrade to
                  borrow against your positions and leverage your trading.
                </p>
              </Col>
              <Link href="/shop" onClick={() => setOpen(false)}>
                <Button color="indigo" size="lg">
                  View membership options
                </Button>
              </Link>
              <p className="text-ink-500 text-xs">
                Free daily loans are still available via the golden chest!
              </p>
            </Col>
          )}
        </div>

        {/* Repayment Section */}
        {hasOutstandingLoan && (
          <PayBackLoanForm
            user={user}
            totalLoan={
              (loanData?.currentFreeLoan ?? 0) +
              (loanData?.currentMarginLoan ?? 0)
            }
            hasLotsOfMoney={hasLotsOfMoney}
            onSuccess={() => {
              refetchTotalLoan()
              refreshLoanDataFresh()
              if (refreshPortfolio) {
                setTimeout(refreshPortfolio, 1000)
              }
            }}
          />
        )}
      </Col>
    </Modal>
  )
}
