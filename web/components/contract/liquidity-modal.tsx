import clsx from 'clsx'
import { APIError } from 'common/api/utils'
import { isMultiCpmm, type MarketContract } from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import {
  getLiquidityPoolsAndBuckets,
  getOwnPendingByUser,
  getPendingBucketSplit,
} from 'common/liquidity-units'
import { formatWithCommas } from 'common/util/format'
import { floatingEqual } from 'common/util/math'
import { sum, sumBy } from 'lodash'
import { useEffect, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { FeedLiquidity } from 'web/components/feed/feed-liquidity'
import { clearAPIGetterCache } from 'client-common/hooks/use-api-getter'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useLiquidity } from 'web/hooks/use-liquidity'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import { MoneyDisplay } from '../bet/money-display'
import { Button } from '../buttons/button'
import { MODAL_CLASS, Modal } from '../layout/modal'
import { Col } from '../layout/col'
import { Row } from '../layout/row'
import { BuyAmountInput } from '../widgets/amount-input'
import { InfoTooltip } from '../widgets/info-tooltip'
import { MOD_ACTION_TEXT_CLASS, ModActionBadge } from '../moderation/mod-action'

export function AddLiquidityModal(props: {
  contract: MarketContract
  isOpen: boolean
  setOpen: (open: boolean) => void
  // When set, subsidize a single answer (its own binary CPMM) instead of the whole market.
  answerId?: string
  answerText?: string
}) {
  const { contract, isOpen, setOpen, answerId, answerText } = props

  // Fetched again whenever the pools or pending liquidity change: the
  // drizzle rewrites the rows as it puts liquidity in, and a preview from
  // stale rows would split a withdrawal wrongly. Only while open: a market
  // page keeps this modal mounted, and its pools change on every trade.
  const liquidities = useLiquidity(
    contract.id,
    getLiquidityRevision(contract),
    isOpen
  )
  // Opened for an answer, its own contributors: those who subsidized it,
  // whoever added it, and those whose liquidity for the whole market was
  // split among answers including it, at its share.
  // Rows of amount 0 (LP share bookkeeping) are nobody's contribution.
  const lps = (liquidities ?? []).flatMap((lp) =>
    lp.amount === 0
      ? []
      : !answerId || lp.answerId === answerId
      ? [lp]
      : lp.answerIds?.includes(answerId)
      ? [{ ...lp, amount: lp.amount / lp.answerIds.length }]
      : []
  )

  const [amount, setAmount] = useState<number | undefined>(0)

  return (
    <Modal open={isOpen} setOpen={setOpen} size="sm" className={MODAL_CLASS}>
      <Col className="gap-6">
        {/* Header */}
        <div>
          <h2 className="text-primary-700 text-2xl font-semibold tracking-tight">
            Liquidity
          </h2>
          <p className="text-ink-500 mt-1 text-sm">
            {answerId
              ? `Subsidize "${
                  answerText ?? 'this answer'
                }" to incentivize more accurate predictions`
              : 'Subsidize this market to incentivize more accurate predictions'}
          </p>
        </div>

        {/* Stats Section */}
        <LiquidityStats
          contract={contract}
          answerId={answerId}
          liquidities={liquidities}
        />

        {/* Action Section */}
        <AddLiquidityControl
          contract={contract}
          amount={amount}
          setAmount={setAmount}
          answerId={answerId}
        />

        {/* Contributors Section */}
        {lps.length > 0 && (
          <div>
            <div className="text-ink-600 mb-2 text-xs font-medium uppercase tracking-wide">
              Contributors
            </div>
            <div className="bg-canvas-50 divide-ink-200 divide-y rounded-lg border">
              {lps.map((lp) => (
                <div key={lp.id} className="px-3 py-2.5">
                  <FeedLiquidity
                    liquidity={lp}
                    isCashContract={contract.token === 'CASH'}
                    avatarSize="xs"
                  />
                </div>
              ))}
            </div>
          </div>
        )}
      </Col>
    </Modal>
  )
}

function LiquidityStats(props: {
  contract: MarketContract
  answerId?: string
  liquidities: LiquidityProvision[] | undefined
}) {
  const { contract, answerId, liquidities } = props
  const isCashContract = contract.token === 'CASH'
  const user = useUser()

  // What the user added that the drizzle hasn't put into the pools yet: on
  // a market that keeps LP shares, theirs until it goes in.
  const market = getLiquidityPoolsAndBuckets(contract)
  const yourPending =
    user && market && liquidities
      ? getOwnPendingByUser(getPendingBucketSplit(market.buckets, liquidities))[
          user.id
        ] ?? 0
      : 0

  // Active liquidity is the total less subsidy still waiting to drizzle in:
  // the market's own and, on a multiple choice market, each open answer's.
  const openAnswers = isMultiCpmm(contract)
    ? contract.answers.filter((a) => !a.resolution)
    : []
  const pending =
    contract.mechanism === 'cpmm-1' || isMultiCpmm(contract)
      ? (contract.subsidyPool ?? 0) +
        sumBy(openAnswers, (a) => a.subsidyPool ?? 0)
      : 0
  const drizzled = contract.totalLiquidity - pending
  const answer = answerId
    ? openAnswers.find((a) => a.id === answerId)
    : undefined

  return (
    <Row className="bg-canvas-50 text-ink-600 flex-wrap gap-x-6 gap-y-2 rounded-lg border px-4 py-3 text-sm">
      <Row className="items-center gap-1.5">
        <span className="text-ink-500">
          {answerId ? 'Market liquidity:' : 'Liquidity:'}
        </span>
        <span className="text-ink-900 font-medium">
          <MoneyDisplay amount={drizzled} isCashContract={isCashContract} />
          {' / '}
          <MoneyDisplay
            amount={contract.totalLiquidity}
            isCashContract={isCashContract}
          />
        </span>
        <InfoTooltip
          text="Subsidies trickle in over time to prevent manipulation. Shows active / total liquidity."
          size="sm"
        />
      </Row>
      {!!answer?.subsidyPool && (
        <Row className="items-center gap-1.5">
          <span className="text-ink-500">Pending for this answer:</span>
          <span className="text-ink-900 font-medium">
            <MoneyDisplay
              amount={answer.subsidyPool}
              isCashContract={isCashContract}
            />
          </span>
          <InfoTooltip
            text="Subsidy for this answer trickles into its pool over time."
            size="sm"
          />
        </Row>
      )}
      {yourPending > 0 && (
        <Row className="items-center gap-1.5">
          <span className="text-ink-500">Yours, pending:</span>
          <span className="text-ink-900 font-medium">
            <MoneyDisplay
              amount={yourPending}
              isCashContract={isCashContract}
            />
          </span>
          <InfoTooltip
            text="Comes back to you whole until it goes into the pool."
            size="sm"
          />
        </Row>
      )}
      {contract.mechanism === 'cpmm-1' && (
        <Row className="items-center gap-1.5">
          <span className="text-ink-500">Pool:</span>
          <span className="text-ink-900 font-medium">
            {formatWithCommas(Math.round(contract.pool.YES))} YES,{' '}
            {formatWithCommas(Math.round(contract.pool.NO))} NO shares
          </span>
        </Row>
      )}
    </Row>
  )
}

export function AddLiquidityControl(props: {
  contract: MarketContract
  amount: number | undefined
  setAmount: (amount: number | undefined) => void
  // When set, the subsidy targets a single answer (its own binary CPMM).
  answerId?: string
}) {
  const { contract, amount, setAmount, answerId } = props
  const { id: contractId, slug, totalLiquidity } = contract

  const [error, setError] = useState<string | undefined>(undefined)
  const [isLoading, setIsLoading] = useState(false)

  const user = useUser()
  const contractOpenAndPublic =
    !contract.isResolved &&
    (contract.closeTime ?? Infinity) > Date.now() &&
    contract.visibility == 'public'

  const addLiquidityEnabled =
    user &&
    (contract.mechanism == 'cpmm-1' || isMultiCpmm(contract)) &&
    contractOpenAndPublic
  const [mode, setMode] = useState<'add' | 'remove'>('add')
  // Every opening reads the previews afresh: what was cached when the
  // modal was last open can be out of date (the pools may have changed
  // while it was closed). Before the getter's first read, in render, as its
  // own effect reads before any effect here would run.
  const opened = useRef(false)
  if (!opened.current) {
    opened.current = true
    clearAPIGetterCache(
      'market/:contractId/liquidity-withdrawal-preview',
      (cached) => cached.contractId === contractId
    )
  }
  // What a withdrawal of the amount does, from the server, which works it
  // out as the withdrawal will (getLiquidityWithdrawalPlan, with the bound
  // on the providers' own positions only it reads): who may withdraw, the
  // most that passes, and each provider's part. Withdrawing is the
  // creator's (the house's on a sweepcash market), and needs liquidity of
  // their own in the market.
  const { data: withdrawal, refresh } = useAPIGetter(
    'market/:contractId/liquidity-withdrawal-preview',
    user && addLiquidityEnabled
      ? {
          contractId,
          amount: mode === 'remove' && amount && amount > 0 ? amount : 0.01,
        }
      : undefined
  )
  // Asked again, for every amount, whenever the pools or pending liquidity
  // change, and on a new subsidy, which is announced once the add has
  // committed (the add's own update of the market can arrive before).
  const askAgain = () => {
    clearAPIGetterCache(
      'market/:contractId/liquidity-withdrawal-preview',
      (cached) => cached.contractId === contractId
    )
    refresh()
  }
  const revision = getLiquidityRevision(contract)
  const seen = useRef(revision)
  useEffect(() => {
    if (seen.current === revision) return
    seen.current = revision
    askAgain()
  }, [revision])
  useApiSubscription({
    topics: [`contract/${contractId}/new-subsidy`],
    onBroadcast: askAgain,
  })
  const canWithdraw =
    !!withdrawal && (withdrawal.ok || withdrawal.mostWithdrawable !== undefined)
  // The house withdrawing from a sweepcash market.
  const withdrawIsAdminAction = canWithdraw && contract.token === 'CASH'
  const maxWithdrawable = withdrawal?.mostWithdrawable ?? 0
  const plan =
    canWithdraw && mode === 'remove' && !!amount && withdrawal?.ok
      ? withdrawal
      : undefined
  const yours = plan?.providers.find((p) => p.userId === user?.id)
  const yourShare = yours?.credit ?? 0
  const yourPendingBack = yours?.ownPending ?? 0
  const othersShare = plan ? plan.amountPlanned - yourShare : 0
  const otherProviders = plan
    ? plan.providers.filter((p) => p.userId !== user?.id).length
    : 0
  const aboveMax = mode === 'remove' && amount && amount > maxWithdrawable
  const newTotal =
    mode === 'add'
      ? totalLiquidity + (amount ?? 0)
      : totalLiquidity - (plan?.amountPlanned ?? amount ?? 0)

  // Pending liquidity: the market's and, on a multiple choice market, each
  // open answer's.
  const pendingNow =
    (contract.subsidyPool ?? 0) +
    (isMultiCpmm(contract)
      ? sumBy(
          contract.answers.filter((a) => !a.resolution),
          (a) => a.subsidyPool ?? 0
        )
      : 0)
  const newTrickleQueue = !amount
    ? undefined
    : mode === 'add'
    ? pendingNow + amount
    : plan
    ? plan.after.subsidyPool + sum(Object.values(plan.after.answerSubsidyPools))
    : undefined

  const newPool = mode === 'remove' ? plan?.after.pool : undefined

  const isCashContract = contract.token === 'CASH'

  const submit = async () => {
    if (!amount) return

    setIsLoading(true)

    try {
      if (mode === 'add') {
        await api('market/:contractId/add-liquidity', {
          amount,
          contractId,
          ...(answerId ? { answerId } : {}),
        })
        toast.success(
          <>
            Success! Added{' '}
            <MoneyDisplay amount={amount} isCashContract={isCashContract} />{' '}
            subsidy.
          </>
        )
      } else {
        const returned = await api('market/:contractId/remove-liquidity', {
          amount,
          contractId,
        })
        toast.success(
          <>
            Success! Withdrew liquidity, of which{' '}
            <MoneyDisplay
              amount={returned.userId === user?.id ? -returned.amount : 0}
              isCashContract={isCashContract}
            />{' '}
            came back to you.
          </>
        )
      }

      setAmount(undefined)
      setError(undefined)
      if (mode === 'add') {
        track('add liquidity', { amount, contractId, slug })
      } else {
        track('remove liquidity', { amount, contractId, slug })
      }
    } catch (e) {
      if (e instanceof APIError) {
        setError(e.message)
      } else {
        setError('Server error')
      }
    } finally {
      setIsLoading(false)
    }
  }

  if (!addLiquidityEnabled) return null

  const hasChanges = !!amount && amount > 0

  return (
    <Col className="gap-4">
      {/* Mode Toggle */}
      {canWithdraw && (
        <div className="bg-canvas-50 inline-flex self-start rounded-lg p-1">
          <button
            onClick={() => setMode('add')}
            className={clsx(
              'rounded-md px-4 py-1.5 text-sm font-medium transition-all',
              mode === 'add'
                ? 'bg-canvas-0 text-ink-900 shadow-sm'
                : 'text-ink-500 hover:text-ink-700'
            )}
          >
            Add
          </button>
          <button
            onClick={() => {
              setMode('remove')
              if (!amount) setAmount(Math.floor(maxWithdrawable))
            }}
            className={clsx(
              'rounded-md px-4 py-1.5 text-sm font-medium transition-all',
              withdrawIsAdminAction && [
                'inline-flex items-center',
                MOD_ACTION_TEXT_CLASS,
              ],
              mode === 'remove'
                ? [
                    'bg-canvas-0 shadow-sm',
                    !withdrawIsAdminAction && 'text-ink-900',
                  ]
                : !withdrawIsAdminAction && 'text-ink-500 hover:text-ink-700'
            )}
          >
            {withdrawIsAdminAction && <ModActionBadge admin className="mr-1" />}
            Withdraw
          </button>
        </div>
      )}

      {mode === 'remove' && (
        <p className="text-ink-500 text-sm">
          A withdrawal first returns all pending liquidity to whoever added it,
          then pays out the pool to every provider by their share. They're
          notified, and can add theirs back.
        </p>
      )}

      {/* Amount Input */}
      <div>
        <BuyAmountInput
          amount={amount}
          onChange={setAmount}
          error={error}
          setError={setError}
          disabled={false}
          quickButtonAmountSize="large"
          token={isCashContract ? 'CASH' : 'M$'}
          disregardUserBalance={mode === 'remove'}
          maximumAmount={mode === 'remove' ? maxWithdrawable : undefined}
        />
      </div>

      {/* Preview Changes */}
      {hasChanges &&
        (mode === 'remove' ? !!plan : contract.mechanism === 'cpmm-1') && (
          <div className="bg-canvas-50 rounded-lg border px-4 py-3">
            <div className="text-ink-600 mb-2 text-xs font-medium uppercase tracking-wide">
              Preview
            </div>
            <div className="space-y-1.5 text-sm">
              <PreviewRow
                label="Total liquidity"
                from={
                  <MoneyDisplay
                    amount={totalLiquidity}
                    isCashContract={isCashContract}
                  />
                }
                to={
                  <MoneyDisplay
                    amount={newTotal}
                    isCashContract={isCashContract}
                  />
                }
              />
              {newTrickleQueue != undefined &&
                !floatingEqual(newTrickleQueue, pendingNow) && (
                  <PreviewRow
                    label="Pending subsidy"
                    from={
                      <MoneyDisplay
                        amount={pendingNow}
                        isCashContract={isCashContract}
                      />
                    }
                    to={
                      <MoneyDisplay
                        amount={newTrickleQueue}
                        isCashContract={isCashContract}
                      />
                    }
                  />
                )}
              {plan && (
                <PreviewRow
                  label="Back to you"
                  to={
                    <MoneyDisplay
                      amount={yourShare}
                      isCashContract={isCashContract}
                    />
                  }
                />
              )}
              {plan && yourPendingBack > 0 && (
                <PreviewRow
                  label="Of which your pending"
                  to={
                    <MoneyDisplay
                      amount={yourPendingBack}
                      isCashContract={isCashContract}
                    />
                  }
                />
              )}
              {plan && otherProviders > 0 && (
                <PreviewRow
                  label={`Back to ${otherProviders} other provider${
                    otherProviders === 1 ? '' : 's'
                  }`}
                  to={
                    <MoneyDisplay
                      amount={othersShare}
                      isCashContract={isCashContract}
                    />
                  }
                />
              )}
              {newPool && contract.mechanism === 'cpmm-1' && (
                <PreviewRow
                  label="Pool"
                  from={
                    <>
                      {formatWithCommas(Math.round(contract.pool.YES))} /{' '}
                      {formatWithCommas(Math.round(contract.pool.NO))}
                    </>
                  }
                  to={
                    <span className={clsx(aboveMax && 'text-scarlet-500')}>
                      {formatWithCommas(Math.round(newPool.YES))} /{' '}
                      {formatWithCommas(Math.round(newPool.NO))}
                    </span>
                  }
                />
              )}
            </div>
          </div>
        )}

      {/* Submit Button */}
      <Button
        onClick={submit}
        disabled={isLoading || !!error || !amount}
        loading={isLoading}
        color={mode === 'add' ? 'indigo' : 'yellow'}
        size="xl"
        className="w-full"
      >
        {mode === 'add' ? 'Add liquidity' : 'Withdraw liquidity'}
      </Button>
    </Col>
  )
}

function PreviewRow(props: {
  label: string
  from?: React.ReactNode
  to: React.ReactNode
}) {
  const { label, from, to } = props
  return (
    <Row className="items-center justify-between">
      <span className="text-ink-500">{label}</span>
      <Row className="items-center gap-2">
        {from !== undefined && (
          <>
            <span className="text-ink-400">{from}</span>
            <span className="text-ink-400">&rarr;</span>
          </>
        )}
        <span className="text-ink-900 font-medium">{to}</span>
      </Row>
    </Row>
  )
}

// What changes whenever a market's pools or pending liquidity do.
const getLiquidityRevision = (contract: MarketContract) =>
  JSON.stringify([
    contract.totalLiquidity,
    contract.subsidyPool,
    'pool' in contract ? contract.pool : undefined,
    isMultiCpmm(contract)
      ? contract.answers.map((a) => [a.poolYes, a.poolNo, a.subsidyPool])
      : undefined,
  ])
