import { CPMMNumericContract } from 'common/contract'
import { Row } from 'web/components/layout/row'
import { Col } from 'web/components/layout/col'
import { Answer } from 'common/answer'
import { Button, IconButton } from 'web/components/buttons/button'
import { useEffect, useMemo, useState } from 'react'
import { capitalize, debounce, find, first, minBy, sumBy } from 'lodash'
import clsx from 'clsx'
import { formatPercent } from 'common/util/format'
import { RangeSlider } from 'web/components/widgets/slider'
import { api } from 'web/lib/api/api'
import { addObjects, removeUndefinedProps } from 'common/util/object'
import { filterDefined } from 'common/util/array'
import { BuyAmountInput } from 'web/components/widgets/amount-input'
import { useFocus } from 'web/hooks/use-focus'
import { useIsAdvancedTrader } from 'web/hooks/use-is-advanced-trader'
import { toast } from 'react-hot-toast'
import { isAndroid, isIOS } from 'web/lib/util/device'
import {
  getRangeContainingValue,
  formatNumberExpectedValue,
  getNumberExpectedValue,
  answerTextToRange,
  getExpectedValuesArray,
  NEW_GRAPH_COLOR,
  answerToRange,
  getPrecision,
} from 'common/src/number'
import { calculateCpmmMultiArbitrageYesBets } from 'common/calculate-cpmm-arbitrage'
import { QuickBetAmountsRow } from 'web/components/bet/bet-panel'
import { scaleLinear } from 'd3-scale'
import { DoubleDistributionChart } from 'web/components/charts/generic-charts'
import { NUMERIC_GRAPH_COLOR } from 'common/numeric-constants'
import { SizedContainer } from 'web/components/sized-container'
import { getFeeTotal, noFees } from 'common/fees'
import { FeeDisplay } from '../bet/fees'
import { XIcon } from '@heroicons/react/solid'
import { useLiveContract } from 'web/hooks/use-contract'
import { MoneyDisplay } from '../bet/money-display'
import { TRADE_TERM } from 'common/envs/constants'
import { useUnfilledBetsAndBalanceByUserId } from 'client-common/hooks/use-bets'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { useUser } from 'web/hooks/use-user'

export const NumericBetPanel = (props: {
  contract: CPMMNumericContract
  labels?: {
    lower: string
    higher: string
  }
  mode?: 'less than' | 'more than'
  // Opens on this range, with its answers already picked. The edges must be
  // answer edges, as the slider's are.
  initialRange?: [number, number]
  // Words for a range ("2029 to 2030"), in place of "2029 ≤ val < 2031".
  formatRange?: (low: number, high: number) => string
}) => {
  const {
    labels = {
      lower: 'Lower',
      higher: 'Higher',
    },
    initialRange,
    formatRange,
  } = props
  const contract = useLiveContract(props.contract)
  const user = useUser()
  const isCreatorBanned =
    !!user &&
    user.id === contract.creatorId &&
    contract.creatorBannedFromBetting === true
  const { answers, min: minimum, max: maximum } = contract
  const [expectedValue, setExpectedValue] = useState(
    getNumberExpectedValue(contract)
  )
  const [betAmount, setBetAmount] = useState<number | undefined>(10)
  const [range, setRange] = useState<[number, number]>(
    initialRange ?? [minimum, maximum]
  )
  const [debouncedRange, setDebouncedRange] = useState<[number, number]>(
    initialRange ?? [minimum, maximum]
  )
  const [debouncedAmount, setDebouncedAmount] = useState(betAmount)
  // 'between' is a range picked for the user: neither end is the market's.
  const [mode, setMode] = useState<
    'less than' | 'more than' | 'between' | undefined
  >(props.mode ?? (initialRange ? 'between' : undefined))
  useEffect(() => {
    if (props.mode) changeMode(props.mode)
  }, [props.mode])
  const isAdvancedTrader = useIsAdvancedTrader()
  const [showDistribution, setShowDistribution] = useState(true)
  const [error, setError] = useState<string | undefined>()
  const [inputRef, focusAmountInput] = useFocus()
  const [isSubmitting, setIsSubmitting] = useState(false)
  const { unfilledBets, balanceByUserId } = useUnfilledBetsAndBalanceByUserId(
    contract.id,
    (params) => api('bets', params),
    (params) => api('users/by-id/balance', params),
    useIsPageVisible
  )
  const stringifiedAnswers = JSON.stringify(answers)

  const rangeLabel = formatRange
    ? formatRange(range[0], range[1])
    : `${range[0]} ≤ val < ${range[1]}`
  const betLabel = showDistribution
    ? rangeLabel
    : mode === 'less than'
    ? `${capitalize(labels.lower)} than ` +
      formatNumberExpectedValue(range[1], contract)
    : mode === 'more than'
    ? formatNumberExpectedValue(range[0], contract) + ` or ${labels.higher}`
    : rangeLabel

  const modeColor = mode ? 'purple' : 'gray-outline'

  const roundToEpsilon = (num: number) => Number(num.toFixed(2))
  const shouldIncludeAnswer = (a: Answer) => {
    const answerRange = answerTextToRange(a.text)
    return answerRange[0] >= range[0] && answerRange[1] <= range[1]
  }
  const answersToBuy = answers.filter((a) => shouldIncludeAnswer(a))

  const placeBet = async () => {
    if (isCreatorBanned) {
      setError('You have blocked yourself from betting on this market.')
      return
    }
    if (!betAmount) {
      setError(`Please enter a ${TRADE_TERM} amount`)
      return
    }
    setIsSubmitting(true)
    setError(undefined)
    toast
      .promise(
        api(
          'multi-bet',
          removeUndefinedProps({
            amount: betAmount ?? 0,
            contractId: contract.id,
            answerIds: filterDefined(answersToBuy.map((a) => a.id)),
          })
        ),
        {
          loading: `Placing ${TRADE_TERM}...`,
          success: `${capitalize(TRADE_TERM)} placed!`,
          error: (e) => e.message,
        }
      )
      .finally(() => setIsSubmitting(false))
  }

  const debounceRange = useMemo(
    () =>
      debounce((range: number[]) => {
        setDebouncedRange(range as [number, number])
      }, 300),
    []
  )
  const updateBetAmount = (amount: number | undefined) => {
    setBetAmount(amount)
    debounceAmount(amount)
  }

  const debounceAmount = useMemo(
    () =>
      debounce((amount: number | undefined) => {
        setDebouncedAmount(amount)
      }, 200),
    []
  )
  const availableRanges = useMemo(
    () => answers.map(answerToRange),
    [answers.length]
  )

  const onChangeRange = (low: number, high: number) => {
    if (low === high) return
    const start =
      minBy(availableRanges, (r) => Math.abs(r[0] - low))?.[0] ?? minimum
    const end =
      minBy(availableRanges, (r) => Math.abs(r[1] - high))?.[1] ?? maximum
    const range = [start, end]
    setRange([
      roundToEpsilon(start),
      roundToEpsilon(end !== start ? (end === maximum ? maximum : end) : end),
    ])
    debounceRange(range)
  }

  const changeMode = (newMode: 'less than' | 'more than') => {
    const newExpectedValue = getNumberExpectedValue(contract)
    setExpectedValue(newExpectedValue)
    const midPointBucket = getRangeContainingValue(newExpectedValue, contract)
    if (newMode === 'less than') {
      setRange([minimum, midPointBucket[1]])
    } else if (newMode === 'more than') {
      setRange([midPointBucket[0], maximum])
    }
    if (!isIOS() && !isAndroid()) {
      focusAmountInput()
    }
    setMode(newMode)
  }

  const {
    currentReturnPercent,
    potentialPayout,
    potentialExpectedValue,
    potentialContractState,
    fees,
  } = useMemo(() => {
    if (!betAmount || !answersToBuy || !mode)
      return {
        currentReturnPercent: '0%',
        potentialPayout: 0,
        potentialExpectedValue: expectedValue,
        potentialContractState: contract,
      }
    const { newBetResults, updatedAnswers, otherBetResults } =
      calculateCpmmMultiArbitrageYesBets(
        answers,
        answersToBuy,
        betAmount,
        undefined,
        unfilledBets,
        balanceByUserId,
        contract.collectedFees,
        // The preview must price with the same arb the backend will use.
        contract.mechanism
      )
    const fees = [...newBetResults, ...otherBetResults].reduce(
      (acc, r) => addObjects(acc, r.totalFees),
      noFees
    )
    const potentialPayout = sumBy(
      first(newBetResults)?.takers ?? [],
      (taker) => taker.shares
    )
    const currentReturn = betAmount
      ? (potentialPayout - betAmount) / betAmount
      : 0
    const currentReturnPercent = formatPercent(currentReturn)
    const potentialContractState = {
      ...contract,
      answers: answers.map(
        (a) => find(updatedAnswers, (update) => update.id === a.id) ?? a
      ),
    }
    const potentialExpectedValue = getNumberExpectedValue(
      potentialContractState
    )
    // console.log('potentialPayout', potentialPayout)

    return {
      currentReturnPercent,
      potentialPayout,
      potentialExpectedValue,
      potentialContractState,
      fees,
    }
  }, [
    debouncedAmount,
    stringifiedAnswers,
    unfilledBets,
    JSON.stringify(balanceByUserId),
    debouncedRange,
    mode,
  ])
  const step = getPrecision(minimum, maximum, answers.length)
  const isCashContract = contract.token === 'CASH'

  return (
    <Col className={'gap-2'}>
      {showDistribution && !!mode && (
        <Col className={'gap-2'}>
          <Row className={'justify-between'}>
            <span className={' text-xl'}>Probability Distribution</span>
            <IconButton
              aria-label="Close probability distribution"
              className={'w-12'}
              onClick={() => setMode(undefined)}
              disabled={isSubmitting}
            >
              <XIcon className={'h-4 w-4'} />
            </IconButton>
          </Row>
          <Row className={'gap-4'}>
            <Row className={'gap-1'}>
              <svg width="20" height="20" viewBox="0 0 120 120">
                <circle
                  cx="60"
                  cy="60"
                  r="50"
                  fill={NUMERIC_GRAPH_COLOR}
                  opacity={0.7}
                />
              </svg>
              <span className={'text-ink-500 text-sm'}>Before purchase</span>
            </Row>
            <Row className={'gap-1'}>
              <svg width="20" height="20" viewBox="0 0 120 120">
                <circle
                  cx="60"
                  cy="60"
                  r="50"
                  fill={NEW_GRAPH_COLOR}
                  opacity={0.7}
                />
              </svg>
              <span className={'text-ink-500 text-sm'}>After purchase</span>
            </Row>
          </Row>
          <Col className={'mb-2 gap-2'}>
            <SizedContainer
              className={clsx('h-[150px] w-full pb-3 pr-6 sm:h-[200px]')}
            >
              {(w, h) => (
                <NumberDistributionChart
                  newColor={NEW_GRAPH_COLOR}
                  contract={contract}
                  updatedContract={potentialContractState}
                  width={w}
                  height={h}
                  range={range}
                />
              )}
            </SizedContainer>
            <RangeSlider
              step={step}
              color={'indigo'}
              className={'-ml-1 mr-4 h-4 items-end'}
              highValue={range[1]}
              lowValue={range[0]}
              setValues={onChangeRange}
              min={minimum}
              max={maximum}
            />
          </Col>
        </Col>
      )}
      {mode === undefined ? (
        <Row className={'items-center justify-center gap-2'}>
          <Button
            color={'red'}
            size={'xl'}
            onClick={() => changeMode('less than')}
            className={'grow'}
          >
            {capitalize(labels.lower)}
          </Button>
          <Button
            color={'green'}
            size={'xl'}
            className={'grow'}
            onClick={() => changeMode('more than')}
          >
            {capitalize(labels.higher)}
          </Button>
        </Row>
      ) : (
        <Col
          className={clsx(
            'mt-2 gap-4 rounded-md px-3 py-2',
            'bg-purple-50 dark:bg-purple-900/30'
          )}
        >
          <Row className={'justify-between'}>
            <span className={'ml-1 text-xl'}>{betLabel}</span>
            <Row className={'items-center'}>
              <Button
                color={'gray-white'}
                size={'2xs'}
                onClick={() => {
                  setShowDistribution(!showDistribution)
                }}
                className={'whitespace-nowrap'}
              >
                {showDistribution ? 'Simple' : 'Advanced'}
              </Button>
              {!showDistribution && (
                <IconButton
                  aria-label="Close advanced numeric bet"
                  className={'w-12'}
                  onClick={() => setMode(undefined)}
                  disabled={isSubmitting}
                >
                  <XIcon className={'h-4 w-4'} />
                </IconButton>
              )}
            </Row>
          </Row>
          <QuickBetAmountsRow
            onAmountChange={updateBetAmount}
            betAmount={betAmount}
          />
          <Row className={' flex-wrap gap-2'}>
            <BuyAmountInput
              parentClassName={isAdvancedTrader ? '' : '!w-64'}
              amount={betAmount}
              onChange={updateBetAmount}
              error={error}
              setError={setError}
              disabled={isSubmitting}
              inputRef={inputRef}
              showSlider={isAdvancedTrader}
            />
            <Col className={'mt-0.5'}>
              <Row className={'gap-1'}>
                <span className={'text-ink-700'}>To win:</span>
                <MoneyDisplay
                  amount={potentialPayout}
                  isCashContract={isCashContract}
                />
                <span className="text-green-500">
                  {'+' + currentReturnPercent}
                </span>
              </Row>
              <Row className={'gap-1'}>
                <span className={'text-ink-700'}>New expected value:</span>
                {formatNumberExpectedValue(potentialExpectedValue, contract)}
              </Row>
            </Col>
          </Row>
          <Row>
            <Button
              size={'xl'}
              color={modeColor}
              className={'w-full'}
              loading={isSubmitting}
              onClick={placeBet}
              disabled={isSubmitting || isCreatorBanned}
            >
              {capitalize(TRADE_TERM)}&nbsp;
              <MoneyDisplay
                amount={betAmount ?? 0}
                isCashContract={isCashContract}
              />
              &nbsp;on&nbsp;
              {betLabel}
            </Button>
          </Row>
          {fees && (
            <div className="text-ink-700 mt-1 text-sm">
              Fees{' '}
              <FeeDisplay amount={betAmount} totalFees={getFeeTotal(fees)} />
            </div>
          )}
        </Col>
      )}
    </Col>
  )
}

export const NumberDistributionChart = (props: {
  contract: CPMMNumericContract
  updatedContract?: CPMMNumericContract
  width: number
  height: number
  range: [number, number]
  newColor: string
  shadedRanges?: [number, number][]
}) => {
  const {
    contract,
    shadedRanges,
    newColor,
    range,
    updatedContract,
    width,
    height,
  } = props
  const { min, max } = contract
  const data = useMemo(
    () => getExpectedValuesArray(contract),
    [contract.answers]
  )
  const otherData = useMemo(
    () => (updatedContract ? getExpectedValuesArray(updatedContract) : []),
    [updatedContract?.answers]
  )
  const maxY = Math.max(...data.map((d) => d.y))
  const otherMaxY = Math.max(...otherData.map((d) => d.y))
  const xScale = scaleLinear([min, max], [0, width])
  const yScale = scaleLinear([0, Math.min(maxY + 0.05, 1)], [height, 0])
  const otherYScale = scaleLinear(
    [0, Math.min(otherMaxY + 0.05, 1)],
    [height, 0]
  )

  return (
    <DoubleDistributionChart
      contract={contract}
      w={width}
      h={height}
      xScale={xScale}
      yScale={maxY > otherMaxY ? yScale : otherYScale}
      data={data}
      otherData={otherData}
      color={NUMERIC_GRAPH_COLOR}
      verticalLines={updatedContract ? range : undefined}
      shadedRanges={shadedRanges}
      newColor={newColor}
    />
  )
}
