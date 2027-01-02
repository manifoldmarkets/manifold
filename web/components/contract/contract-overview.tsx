import clsx from 'clsx'
import { ReactNode, memo, useEffect, useMemo, useRef, useState } from 'react'

import { useEvent } from 'client-common/hooks/use-event'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { Answer, MultiSort, getDefaultSort } from 'common/answer'
import { DisplayUser } from 'common/api/user-types'
import { Bet } from 'common/bet'
import { getAutoBountyPayoutPerHour } from 'common/bounty'
import { getAnswerProbability } from 'common/calculate'
import { HistoryPoint, MultiPoints } from 'common/chart'
import { ChartPosition } from 'common/chart-position'
import {
  BinaryContract,
  BinaryOrPseudoNumericContract,
  BountiedQuestionContract,
  CPMMMultiContract,
  CPMMNumericContract,
  Contract,
  MultiDateContract,
  MultiNumericContract,
  PseudoNumericContract,
  StonkContract,
  dayProbChange,
  getMainBinaryMCAnswer,
  isBinaryMulti,
  isMultiCpmm,
  tradingAllowed,
} from 'common/contract'
import { isAdminId, isModId } from 'common/envs/constants'
import { getDefaultGraphedAnswerIds } from 'common/multi-chart'
import { Period, periodDurations } from 'common/period'
import { getIsLive } from 'common/sports-info'
import { NEW_GRAPH_COLOR } from 'common/src/number'
import { type ChartAnnotation } from 'common/supabase/chart-annotations'
import { filterDefined } from 'common/util/array'
import { formatMoney, formatPercent } from 'common/util/format'
import { searchInAny } from 'common/util/parse'
import { isEqual, orderBy } from 'lodash'
import { FaArrowDown, FaArrowUp, FaChartArea } from 'react-icons/fa'
import { BinaryMultiAnswersPanel } from 'web/components/answers/binary-multi-answers-panel'
import {
  NumberDistributionChart,
  NumericBetPanel,
} from 'web/components/answers/numeric-bet-panel'
import { NumberContractChart } from 'web/components/charts/contract/number'
import { UserPositionSearchButton } from 'web/components/charts/user-position-search-button'
import {
  BinaryResolutionOrChance,
  MultiDateResolutionOrExpectation,
  MultiNumericResolutionOrExpectation,
  NumberResolutionOrExpectation,
  PseudoNumericResolutionOrExpectation,
  StonkPrice,
} from 'web/components/contract/contract-price'
import { SizedContainer } from 'web/components/sized-container'
import { useAnnotateChartTools } from 'web/hooks/use-chart-annotations'
import { useChartPositions } from 'web/hooks/use-chart-positions'
import { useLiveContract } from 'web/hooks/use-contract'
import { useIsMobile } from 'web/hooks/use-is-mobile'
import { useUser } from 'web/hooks/use-user'
import {
  ValueStore,
  createValueStore,
  useValueStore,
} from 'web/hooks/use-value-store'
import {
  AnswersResolvePanel,
  IndependentAnswersResolvePanel,
  IndependentAnswersUnresolvePanel,
} from '../answers/answer-resolve-panel'
import { AnswersPanel } from '../answers/answers-panel'
import { BuyPanel } from '../bet/bet-panel'
import { NextMarketPrompt } from '../bet/next-market-prompt'
import { UserBetsSummary } from '../bet/user-bet-summary'
import {
  ChartAnnotations,
  EditChartAnnotationsButton,
} from '../charts/chart-annotations'
import { ChartPositionsCarousel } from '../charts/chart-positions'
import { MultiBinaryChart, SizedBinaryChart } from '../charts/contract/binary'
import { ChoiceContractChart, getAnswerColor } from '../charts/contract/choice'
import { MultiDateContractChart } from '../charts/contract/multi-date'
import { MultiNumericContractChart } from '../charts/contract/multi-numeric'
import { PseudoNumericContractChart } from '../charts/contract/pseudo-numeric'
import { StonkContractChart } from '../charts/contract/stonk'
import {
  useDataZoomFetcher,
  useMultiChoiceDataZoomFetcher,
} from '../charts/contract/zoom-utils'
import { getEndDate, useZoom } from '../charts/helpers'
import { TimeRangePicker } from '../charts/time-range-picker'
import { Col } from '../layout/col'
import { Row } from '../layout/row'
import { CancelLabel } from '../outcome-label'
import { PerpOverview } from '../perps/perp-overview'
import { PollPanel } from '../poll/poll-panel'
import { AlertBox } from '../widgets/alert-box'
import { GradientContainer } from '../widgets/gradient-container'
import { LoadingIndicator } from '../widgets/loading-indicator'
import { Tooltip } from '../widgets/tooltip'

export const ContractOverview = memo(
  (props: {
    contract: Contract
    // Empty if the page has no history to draw. Most charts would fill the gap
    // with a flat line from the opening odds, so they are left out instead.
    betPoints: HistoryPoint<Partial<Bet>>[] | MultiPoints
    // The time of the latest bet among the rows the server-rendered part of
    // betPoints was made from.
    serverLastBetTime?: number
    // The answers the page was rendered with chart points for.
    serverPointAnswerIds?: string[]
    // The time of the newest bet in the page's own feed that moved a
    // probability, if there is one.
    latestPageBetTime?: number
    // Whether the contract is the live one, loaded since the page opened, or
    // still the one the page was rendered with. Taken as live if not given.
    hasLiveContract?: boolean
    showResolver: boolean
    showUnresolver: boolean
    resolutionRating?: ReactNode
    setShowResolver: (show: boolean) => void
    setShowUnresolver: (show: boolean) => void
    onAnswerCommentClick: (answer: Answer) => void
    chartAnnotations: ChartAnnotation[]
    hideGraph: boolean
    setHideGraph: (hide: boolean) => void
    graphUser?: DisplayUser
    setGraphUser?: (user: DisplayUser | undefined) => void
  }) => {
    const {
      betPoints,
      contract,
      showResolver,
      showUnresolver,
      resolutionRating,
      setShowResolver,
      setShowUnresolver,
      onAnswerCommentClick,
      chartAnnotations,
      hideGraph,
      setHideGraph,
      graphUser,
      setGraphUser,
    } = props

    switch (contract.outcomeType) {
      case 'BINARY':
        return (
          <BinaryOverview
            betPoints={betPoints as any}
            contract={contract}
            resolutionRating={resolutionRating}
            chartAnnotations={chartAnnotations}
            graphUser={graphUser}
            setGraphUser={setGraphUser}
            zoomY
          />
        )
      case 'PSEUDO_NUMERIC':
        return (
          <PseudoNumericOverview
            contract={contract}
            betPoints={betPoints as any}
            resolutionRating={resolutionRating}
          />
        )

      case 'QUADRATIC_FUNDING':
        return <AlertBox title="Quadratic Funding markets are deprecated" />
      case 'MULTIPLE_CHOICE':
        if (isBinaryMulti(contract)) {
          return (
            <BinaryChoiceOverview
              contract={contract as CPMMMultiContract}
              points={betPoints as any}
              showResolver={showResolver}
              setShowResolver={setShowResolver}
              resolutionRating={resolutionRating}
              chartAnnotations={chartAnnotations}
              zoomY
            />
          )
        }
        return (
          <ChoiceOverview
            contract={contract}
            points={betPoints as MultiPoints}
            serverLastBetTime={props.serverLastBetTime}
            serverPointAnswerIds={props.serverPointAnswerIds ?? NO_ANSWER_IDS}
            latestPageBetTime={props.latestPageBetTime}
            hasLiveContract={props.hasLiveContract ?? true}
            showResolver={showResolver}
            showUnresolver={showUnresolver}
            setShowResolver={setShowResolver}
            setShowUnresolver={setShowUnresolver}
            resolutionRating={resolutionRating}
            onAnswerCommentClick={onAnswerCommentClick}
            chartAnnotations={chartAnnotations}
            hideGraph={hideGraph}
            setHideGraph={setHideGraph}
            graphUser={graphUser}
            setGraphUser={setGraphUser}
            zoomY
          />
        )
      case 'MULTI_NUMERIC':
        return (
          <MultiNumericOverview
            contract={contract}
            points={betPoints as MultiPoints}
            showResolver={showResolver}
            showUnresolver={showUnresolver}
            setShowResolver={setShowResolver}
            setShowUnresolver={setShowUnresolver}
            resolutionRating={resolutionRating}
            onAnswerCommentClick={onAnswerCommentClick}
          />
        )
      case 'DATE':
        return (
          <MultiDateOverview
            contract={contract}
            points={betPoints as MultiPoints}
            showResolver={showResolver}
            showUnresolver={showUnresolver}
            setShowResolver={setShowResolver}
            setShowUnresolver={setShowUnresolver}
            resolutionRating={resolutionRating}
            onAnswerCommentClick={onAnswerCommentClick}
          />
        )
      case 'NUMBER':
        return (
          <NumberOverview
            contract={contract}
            points={betPoints as MultiPoints}
            showResolver={showResolver}
            setShowResolver={setShowResolver}
            resolutionRating={resolutionRating}
            onAnswerCommentClick={onAnswerCommentClick}
            chartAnnotations={chartAnnotations}
          />
        )
      case 'STONK':
        return (
          <StonkOverview contract={contract} betPoints={betPoints as any} />
        )
      case 'BOUNTIED_QUESTION':
        return <BountyPanel contract={contract} />
      case 'POLL':
        return <PollPanel contract={contract} />
      case 'PERP':
        return <PerpOverview contract={contract} />
      default:
        return <AlertBox title="Invalid contract" />
    }
  }
)

export const BinaryOverview = (props: {
  contract: BinaryContract
  betPoints: HistoryPoint<Partial<Bet>>[]
  resolutionRating?: ReactNode
  chartAnnotations: ChartAnnotation[]
  zoomY?: boolean
  graphUser?: DisplayUser
  setGraphUser?: (user: DisplayUser | undefined) => void
}) => {
  const { contract, resolutionRating, zoomY, graphUser, setGraphUser } = props

  const [showZoomer, setShowZoomer] = useState(false)
  const { currentTimePeriod, setTimePeriod, maxRange, zoomParams } =
    useTimePicker(contract, () => setShowZoomer(true))

  const { points, loading } = useDataZoomFetcher({
    contract,
    viewXScale: zoomParams?.viewXScale,
    points: props.betPoints,
  })

  const {
    pointerMode,
    setPointerMode,
    hoveredAnnotation,
    setHoveredAnnotation,
    chartAnnotations,
    enableAdd,
    addIsModAction,
  } = useAnnotateChartTools(contract, props.chartAnnotations)

  const currentUser = useUser()
  const {
    chartPositions,
    setHoveredChartPosition,
    hoveredChartPosition,
    displayUser,
    setDisplayUser,
  } = useChartPositions(contract, graphUser, setGraphUser)

  const isMobile = useIsMobile()
  return (
    <>
      <Row className="flex-wrap items-end justify-between gap-y-1 sm:gap-x-4">
        <Col>
          <Row className="items-baseline">
            <BinaryResolutionOrChance contract={contract} />
            {!!dayProbChange(contract) && (
              <Tooltip text={`1-day probability change`}>
                <Row
                  className={clsx(
                    'text-ink-700 inline-flex items-center rounded-full px-1 align-middle text-xs sm:mx-1',
                    contract.probChanges.day > 0
                      ? 'text-teal-600'
                      : 'text-scarlet-500'
                  )}
                >
                  {contract.probChanges.day > 0 ? (
                    <FaArrowUp className="mr-0.5 h-2.5 w-2.5" />
                  ) : (
                    <FaArrowDown className="mr-0.5 h-2.5 w-2.5" />
                  )}
                  {dayProbChange(contract)}
                </Row>
              </Tooltip>
            )}
          </Row>
          {resolutionRating}
        </Col>
        <Row className="ml-auto flex-wrap items-center justify-end gap-1">
          {loading && !isMobile && (
            <LoadingIndicator spinnerColor="border-ink-400" size="sm" />
          )}
          <UserPositionSearchButton
            currentUser={currentUser}
            displayUser={displayUser}
            contract={contract}
            setDisplayUser={setDisplayUser}
          />
          {enableAdd && (
            <EditChartAnnotationsButton
              pointerMode={pointerMode}
              setPointerMode={setPointerMode}
              modAction={addIsModAction}
            />
          )}
          <TimeRangePicker
            currentTimePeriod={currentTimePeriod}
            setCurrentTimePeriod={setTimePeriod}
            maxRange={maxRange}
            color="green"
            className="max-sm:gap-1"
            ignoreLabels={isMobile ? ['6H'] : undefined}
          />
        </Row>
      </Row>

      <SizedBinaryChart
        showZoomer={showZoomer}
        showAnnotations={true}
        zoomParams={zoomParams}
        betPoints={points}
        contract={contract}
        hoveredAnnotation={hoveredAnnotation}
        setHoveredAnnotation={setHoveredAnnotation}
        pointerMode={pointerMode}
        chartAnnotations={chartAnnotations}
        chartPositions={chartPositions}
        hoveredChartPosition={hoveredChartPosition}
        setHoveredChartPosition={setHoveredChartPosition}
        zoomY={zoomY}
      />
      {tradingAllowed(contract) && <BinaryBetPanel contract={contract} />}
    </>
  )
}

const NO_ANSWER_IDS: string[] = []

// How long the pointer must rest on an answer that is not on the chart before
// the chart previews it. Previewing adds a line and can rescale the chart, so
// it should not happen for every row the pointer crosses.
const HOVER_PREVIEW_DELAY_MS = 150

const ChoiceOverview = (props: {
  points: MultiPoints
  // The time of the latest bet among the rows `points` was made from.
  serverLastBetTime: number | undefined
  // The answers the page was rendered with chart points for.
  serverPointAnswerIds: string[]
  // The time of the newest bet in the page's own feed that moved a
  // probability, if there is one.
  latestPageBetTime: number | undefined
  // Whether the contract is the live one, loaded since the page opened.
  hasLiveContract: boolean
  contract: CPMMMultiContract
  showResolver: boolean
  showUnresolver: boolean
  resolutionRating?: ReactNode
  setShowResolver: (show: boolean) => void
  setShowUnresolver: (show: boolean) => void
  onAnswerCommentClick: (answer: Answer) => void
  chartAnnotations: ChartAnnotation[]
  zoomY?: boolean
  hideGraph: boolean
  setHideGraph: (hide: boolean) => void
  graphUser?: DisplayUser
  setGraphUser?: (user: DisplayUser | undefined) => void
}) => {
  const {
    contract,
    showResolver,
    showUnresolver,
    resolutionRating,
    setShowResolver,
    setShowUnresolver,
    onAnswerCommentClick,
    zoomY,
    hideGraph,
    setHideGraph,
    graphUser,
    setGraphUser,
  } = props

  const currentUser = useUser()
  const currentUserId = currentUser?.id
  const [showZoomer, setShowZoomer] = useState(false)
  const { currentTimePeriod, setTimePeriod, maxRange, zoomParams } =
    useTimePicker(contract, () => setShowZoomer(true))

  // The answer the pointer is on. It is kept outside React state so that
  // moving the pointer over the answer list re-renders the chart and nothing
  // else.
  const hoverStore = useMemo(
    () => createValueStore<string | undefined>(undefined),
    []
  )
  const [selectedAnswerIds, setSelectedAnswerIds] = useState<string[]>([])
  const shouldAnswersSumToOne =
    'shouldAnswersSumToOne' in contract ? contract.shouldAnswersSumToOne : true

  const [query, setQuery] = usePersistentInMemoryState(
    '',
    'create-answer-text' + contract.id
  )

  // Until the user picks answers, the chart draws the likeliest ones (the
  // likeliest matches while searching), whatever order the list is sorted in.
  // It follows the live market, but an answer already drawn keeps its place
  // until another clearly outranks it, so lines don't swap with every bet.
  // A search with no match leaves the chart as it was: the same box is where a
  // new answer is typed, and the chart should not empty while one is.
  //
  // What the last render to reach the screen drew by default.
  const previousDefaults = useRef<{ query: string; ids: string[] }>()
  const defaultAnswerIdsToGraph = useMemo(() => {
    const matches = query
      ? contract.answers.filter((a) => searchInAny(query, a.text))
      : []
    const previous = previousDefaults.current
    const sameSearch = previous?.query === query
    const ids = getDefaultGraphedAnswerIds(
      contract,
      matches.length ? matches : contract.answers,
      sameSearch ? previous.ids : undefined
    )
    // The same array while the choice is the same, so the chart can skip work.
    return sameSearch && isEqual(previous.ids, ids) ? previous.ids : ids
  }, [contract, query])
  // Recorded in an effect, not while rendering, so a render that React runs
  // twice or throws away leaves nothing behind.
  useEffect(() => {
    previousDefaults.current = { query, ids: defaultAnswerIdsToGraph }
  }, [query, defaultAnswerIdsToGraph])
  const graphedAnswerIds = selectedAnswerIds.length
    ? selectedAnswerIds
    : defaultAnswerIdsToGraph

  // An answer already on the chart is highlighted at once. One that isn't is
  // previewed only once the pointer rests on its row.
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>()
  const onAnswerHover = useEvent((answer: Answer | undefined) => {
    clearTimeout(hoverTimer.current)
    if (!answer || graphedAnswerIds.includes(answer.id)) {
      hoverStore.set(answer?.id)
    } else {
      hoverTimer.current = setTimeout(
        () => hoverStore.set(answer.id),
        HOVER_PREVIEW_DELAY_MS
      )
    }
  })
  useEffect(() => () => clearTimeout(hoverTimer.current), [])

  const defaultSort = getDefaultSort(contract)
  const [sort, setSort] = usePersistentInMemoryState<MultiSort>(
    defaultSort,
    'answer-sort' + contract.id
  )
  const [showSetDefaultSort, setShowSetDefaultSort] = useState(false)
  useEffect(() => {
    if (
      ((contract.sort && sort !== contract.sort) ||
        (!contract.sort && sort !== defaultSort)) &&
      currentUserId &&
      (isModId(currentUserId) ||
        isAdminId(currentUserId) ||
        contract.creatorId === currentUserId)
    )
      setShowSetDefaultSort(true)
  }, [sort, contract.sort])

  const {
    pointerMode,
    setPointerMode,
    hoveredAnnotation,
    setHoveredAnnotation,
    chartAnnotations,
    enableAdd,
    addIsModAction,
  } = useAnnotateChartTools(contract, props.chartAnnotations)
  const {
    chartPositions,
    setHoveredChartPosition,
    hoveredChartPosition,
    displayUser,
    setDisplayUser,
  } = useChartPositions(contract, graphUser, setGraphUser)
  const contractPositionAnswerIds = chartPositions.map((cp) => cp.answerId)
  useEffect(() => {
    setSelectedAnswerIds(filterDefined(contractPositionAnswerIds))
  }, [JSON.stringify(contractPositionAnswerIds)])

  function addAnswerToGraph(answer: Answer) {
    setSelectedAnswerIds((answers) =>
      answers.includes(answer.id)
        ? answers.filter((a) => a !== answer.id)
        : [...answers, answer.id]
    )
  }
  // The same function from render to render, so the answer list can skip
  // renders that change nothing it shows.
  const onAnswerClick = useEvent((answer: Answer) => {
    if (hideGraph) {
      setSelectedAnswerIds([answer.id])
      setHideGraph(false)
    } else addAnswerToGraph(answer)
  })
  const { points, loading } = useMultiChoiceDataZoomFetcher({
    contract,
    viewXScale: zoomParams?.viewXScale,
    points: props.points,
    createdTime: contract.createdTime,
    serverLastBetTime: props.serverLastBetTime,
    serverPointAnswerIds: props.serverPointAnswerIds,
    latestPageBetTime: props.latestPageBetTime,
    hasLiveContract: props.hasLiveContract,
    isShown: !hideGraph,
    isZoomed: currentTimePeriod !== 'allTime',
    graphedAnswerIds,
    previewStore: hoverStore,
  })
  return (
    <>
      <Row className="relative flex-wrap justify-between gap-2">
        {contract.resolution === 'CANCEL' ? (
          <div className="flex items-end gap-2 text-2xl sm:text-3xl">
            <span className="text-base">Resolved</span>
            <CancelLabel />
          </div>
        ) : (
          <div />
        )}
        {!hideGraph && (
          <>
            <Row className="relative ml-auto flex-wrap items-center justify-end gap-1">
              {loading && (
                <LoadingIndicator spinnerColor="border-ink-400" size="sm" />
              )}
              <UserPositionSearchButton
                currentUser={currentUser}
                displayUser={displayUser}
                contract={contract}
                setDisplayUser={setDisplayUser}
              />
              {enableAdd && (
                <EditChartAnnotationsButton
                  pointerMode={pointerMode}
                  setPointerMode={setPointerMode}
                  modAction={addIsModAction}
                />
              )}
              <TimeRangePicker
                currentTimePeriod={currentTimePeriod}
                setCurrentTimePeriod={setTimePeriod}
                maxRange={maxRange}
                color="indigo"
              />
            </Row>
          </>
        )}
      </Row>
      {isMultiCpmm(contract) && !hideGraph && (
        <ChoiceChart
          hoverStore={hoverStore}
          contract={contract}
          points={points}
          graphedAnswerIds={graphedAnswerIds}
          selectedAnswerIds={selectedAnswerIds}
          showZoomer={showZoomer}
          zoomParams={zoomParams}
          pointerMode={pointerMode}
          setHoveredAnnotation={setHoveredAnnotation}
          hoveredAnnotation={hoveredAnnotation}
          chartAnnotations={chartAnnotations}
          chartPositions={chartPositions}
          hoveredChartPosition={hoveredChartPosition}
          setHoveredChartPosition={setHoveredChartPosition}
          zoomY={zoomY}
        />
      )}
      {chartAnnotations?.length && !hideGraph ? (
        <ChartAnnotations
          annotations={chartAnnotations}
          hoveredAnnotation={hoveredAnnotation}
          setHoveredAnnotation={setHoveredAnnotation}
        />
      ) : null}
      {chartPositions?.length > 0 &&
      !hideGraph &&
      selectedAnswerIds.length > 0 ? (
        <ChartPositionsCarousel
          positions={chartPositions.filter(
            (cp) => cp.answerId && selectedAnswerIds.includes(cp.answerId)
          )}
          hoveredPosition={hoveredChartPosition}
          setHoveredPosition={setHoveredChartPosition}
          answers={contract.answers}
        />
      ) : null}
      {!shouldAnswersSumToOne && isMultiCpmm(contract) && showUnresolver ? (
        <IndependentAnswersUnresolvePanel
          contract={contract}
          onClose={() => setShowUnresolver(false)}
          show={showUnresolver}
        />
      ) : !shouldAnswersSumToOne && isMultiCpmm(contract) ? (
        <IndependentAnswersResolvePanel
          contract={contract}
          onClose={() => setShowResolver(false)}
          show={showResolver}
        />
      ) : showResolver ? (
        <GradientContainer>
          <AnswersResolvePanel
            contract={contract as CPMMMultiContract}
            onClose={() => setShowResolver(false)}
          />
        </GradientContainer>
      ) : null}
      {!showResolver && !showUnresolver && (
        <>
          {resolutionRating}
          <AnswersPanel
            selectedAnswerIds={selectedAnswerIds}
            contract={contract}
            onAnswerCommentClick={onAnswerCommentClick}
            onAnswerHover={onAnswerHover}
            onAnswerClick={onAnswerClick}
            sort={sort}
            setSort={setSort}
            query={query}
            setQuery={setQuery}
            showSetDefaultSort={showSetDefaultSort}
            className={hideGraph ? '-mt-4' : ''}
          />
        </>
      )}
    </>
  )
}
// The chart of a multiple choice market, in a component of its own so that it
// alone re-renders as the pointer moves over the answer list.
const ChoiceChart = (
  props: Omit<
    Parameters<typeof ChoiceContractChart>[0],
    | 'width'
    | 'height'
    | 'multiPoints'
    | 'highlightAnswerId'
    | 'selectedAnswerIds'
    | 'chartPositions'
  > & {
    hoverStore: ValueStore<string | undefined>
    points: MultiPoints
    // The answers to draw, and the ones the user picked (none: the defaults).
    graphedAnswerIds: string[]
    selectedAnswerIds: string[]
    chartPositions: ChartPosition[]
  }
) => {
  const {
    hoverStore,
    points,
    graphedAnswerIds,
    selectedAnswerIds,
    chartPositions,
    showZoomer,
    ...chartProps
  } = props
  const hoverAnswerId = useValueStore(hoverStore)
  const shownPositions = useMemo(
    () =>
      chartPositions?.filter((cp) =>
        hoverAnswerId
          ? cp.answerId === hoverAnswerId
          : selectedAnswerIds.length === 0 ||
            (cp.answerId && selectedAnswerIds.includes(cp.answerId))
      ),
    [chartPositions, hoverAnswerId, selectedAnswerIds]
  )

  return (
    <SizedContainer
      className={clsx(
        // mt-2 keeps the top axis label clear of the controls above.
        'mt-2 h-[150px] w-full pb-4 pr-10 sm:h-[250px]',
        showZoomer && 'mb-12'
      )}
    >
      {(w, h) => (
        <ChoiceContractChart
          {...chartProps}
          showZoomer={showZoomer}
          width={w}
          height={h}
          multiPoints={points}
          highlightAnswerId={hoverAnswerId}
          selectedAnswerIds={graphedAnswerIds}
          chartPositions={shownPositions}
        />
      )}
    </SizedContainer>
  )
}

const NumberOverview = (props: {
  points: MultiPoints
  contract: CPMMNumericContract
  showResolver: boolean
  resolutionRating?: ReactNode
  setShowResolver: (show: boolean) => void
  onAnswerCommentClick: (answer: Answer) => void
  chartAnnotations: ChartAnnotation[]
}) => {
  const { points, contract, showResolver, resolutionRating, setShowResolver } =
    props
  const { min, max } = contract
  const {
    currentTimePeriod,
    setCustomTimePeriod,
    setTimePeriod,
    maxRange,
    zoomParams,
  } = useTimePicker(contract, undefined, 'custom')
  const [showDistribution, setShowDistribution] = useState(true)
  // The distribution is drawn from the answers, so it doesn't need any.
  const hasHistory = Object.keys(points).length > 0
  const {
    pointerMode,
    setPointerMode,
    hoveredAnnotation,
    setHoveredAnnotation,
    chartAnnotations,
    enableAdd,
    addIsModAction,
  } = useAnnotateChartTools(contract, props.chartAnnotations)

  return (
    <>
      <Row className="flex-wrap justify-between gap-2">
        <NumberResolutionOrExpectation contract={contract} />
        {resolutionRating}
        <Row className="ml-auto flex-wrap items-center justify-end gap-1">
          {enableAdd && !showDistribution && (
            <EditChartAnnotationsButton
              pointerMode={pointerMode}
              setPointerMode={setPointerMode}
              modAction={addIsModAction}
            />
          )}
          <button
            aria-label="Show distribution"
            aria-pressed={showDistribution}
            className={clsx(
              'text-ink-500 hover:text-ink-700 rounded-l-md ',
              'border-ink-500 -mr-1.5 border border-opacity-50 px-1.5 '
            )}
            onClick={() => {
              setShowDistribution(true)
              setCustomTimePeriod('custom')
            }}
          >
            <div
              className={clsx(
                'rounded-md px-1 py-1.5',
                showDistribution && 'bg-primary-100'
              )}
            >
              <FaChartArea
                className={clsx('h-4 w-4', showDistribution && 'text-ink-800')}
              />
            </div>
          </button>
          <TimeRangePicker
            currentTimePeriod={currentTimePeriod}
            setCurrentTimePeriod={(period) => {
              setShowDistribution(false)
              setTimePeriod(period)
            }}
            maxRange={maxRange}
            color="indigo"
            className={'rounded-l-none'}
          />
        </Row>
      </Row>
      {(hasHistory || showDistribution) && isMultiCpmm(contract) && (
        <SizedContainer
          className={clsx(
            'h-[150px] w-full pb-4 pr-10 sm:h-[250px]',
            !showDistribution && 'mb-12'
          )}
        >
          {(w, h) => (
            <>
              <div className={clsx(!showDistribution ? 'hidden' : 'block')}>
                <NumberDistributionChart
                  newColor={NEW_GRAPH_COLOR}
                  contract={contract}
                  width={w}
                  height={h}
                  range={[min, max]}
                />
              </div>
              {/*// The chart component must be instantiated for useZoom to work*/}
              {hasHistory && (
                <div className={clsx(showDistribution ? 'hidden' : 'block')}>
                  <NumberContractChart
                    width={w}
                    height={h}
                    multiPoints={points}
                    zoomParams={zoomParams}
                    contract={contract}
                    showZoomer={true}
                    zoomY
                  />
                </div>
              )}
            </>
          )}
        </SizedContainer>
      )}
      {chartAnnotations?.length ? (
        <ChartAnnotations
          annotations={chartAnnotations}
          hoveredAnnotation={hoveredAnnotation}
          setHoveredAnnotation={setHoveredAnnotation}
        />
      ) : null}
      {showResolver ? (
        <GradientContainer>
          <AnswersResolvePanel
            contract={contract}
            onClose={() => setShowResolver(false)}
          />
        </GradientContainer>
      ) : (
        <>
          {resolutionRating}
          {tradingAllowed(contract) && <NumericBetPanel contract={contract} />}
        </>
      )}
    </>
  )
}

const MultiNumericOverview = (props: {
  points: MultiPoints
  contract: MultiNumericContract
  showResolver: boolean
  showUnresolver: boolean
  resolutionRating?: ReactNode
  setShowResolver: (show: boolean) => void
  setShowUnresolver: (show: boolean) => void
  onAnswerCommentClick: (answer: Answer) => void
}) => {
  const {
    points,
    contract,
    showResolver,
    showUnresolver,
    resolutionRating,
    setShowResolver,
    setShowUnresolver,
    onAnswerCommentClick,
  } = props

  const [showZoomer, setShowZoomer] = useState(false)
  const { currentTimePeriod, setTimePeriod, maxRange, zoomParams } =
    useTimePicker(contract, () => setShowZoomer(true))

  return (
    <>
      <Row className="relative flex-wrap justify-between gap-2">
        <MultiNumericResolutionOrExpectation contract={contract} />
        <Row className="relative ml-auto flex-wrap items-center justify-end gap-1">
          <TimeRangePicker
            className="h-[2.4rem]"
            currentTimePeriod={currentTimePeriod}
            setCurrentTimePeriod={setTimePeriod}
            maxRange={maxRange}
            color="indigo"
          />
        </Row>
      </Row>
      {!!Object.keys(points).length && (
        <SizedContainer
          className={clsx('mb-12 h-[150px] w-full pb-4 pr-10 sm:h-[200px]')}
        >
          {(w, h) => (
            <MultiNumericContractChart
              width={w}
              height={h}
              multiPoints={points}
              zoomParams={zoomParams}
              contract={contract}
              showZoomer={showZoomer}
              zoomY
            />
          )}
        </SizedContainer>
      )}
      {!contract.shouldAnswersSumToOne && showUnresolver ? (
        <IndependentAnswersUnresolvePanel
          contract={contract}
          onClose={() => setShowUnresolver(false)}
          show={showUnresolver}
        />
      ) : !contract.shouldAnswersSumToOne ? (
        <IndependentAnswersResolvePanel
          show={showResolver}
          contract={contract}
          onClose={() => setShowResolver(false)}
        />
      ) : showResolver ? (
        <GradientContainer>
          <AnswersResolvePanel
            contract={contract}
            onClose={() => setShowResolver(false)}
          />
        </GradientContainer>
      ) : null}
      {!showResolver && !showUnresolver && (
        <>
          {resolutionRating}
          <AnswersPanel
            hideSearch
            selectedAnswerIds={[]}
            contract={contract}
            onAnswerCommentClick={onAnswerCommentClick}
            sort={getDefaultSort(contract)}
            setSort={() => {}}
            query={''}
            setQuery={() => {}}
          />
        </>
      )}
    </>
  )
}
const MultiDateOverview = (props: {
  points: MultiPoints
  contract: MultiDateContract
  showResolver: boolean
  showUnresolver: boolean
  resolutionRating?: ReactNode
  setShowResolver: (show: boolean) => void
  setShowUnresolver: (show: boolean) => void
  onAnswerCommentClick: (answer: Answer) => void
}) => {
  const {
    points,
    contract,
    showResolver,
    showUnresolver,
    resolutionRating,
    setShowResolver,
    setShowUnresolver,
    onAnswerCommentClick,
  } = props

  const [showZoomer, setShowZoomer] = useState(false)
  const { currentTimePeriod, setTimePeriod, maxRange, zoomParams } =
    useTimePicker(contract, () => setShowZoomer(true))

  return (
    <>
      <Row className="relative flex-wrap justify-between gap-2">
        <MultiDateResolutionOrExpectation contract={contract} />
        <Row className="relative ml-auto flex-wrap items-center justify-end gap-1">
          <TimeRangePicker
            className="h-[2.4rem]"
            currentTimePeriod={currentTimePeriod}
            setCurrentTimePeriod={setTimePeriod}
            maxRange={maxRange}
            color="indigo"
          />
        </Row>
      </Row>
      {!!Object.keys(points).length && (
        <SizedContainer
          className={clsx('mb-12 h-[150px] w-full pb-4 pr-10 sm:h-[200px]')}
        >
          {(w, h) => (
            <MultiDateContractChart
              width={w}
              height={h}
              multiPoints={points}
              zoomParams={zoomParams}
              contract={contract}
              showZoomer={showZoomer}
              zoomY
            />
          )}
        </SizedContainer>
      )}
      {!contract.shouldAnswersSumToOne && showUnresolver ? (
        <IndependentAnswersUnresolvePanel
          contract={contract}
          onClose={() => setShowUnresolver(false)}
          show={showUnresolver}
        />
      ) : !contract.shouldAnswersSumToOne ? (
        <IndependentAnswersResolvePanel
          show={showResolver}
          contract={contract}
          onClose={() => setShowResolver(false)}
        />
      ) : showResolver ? (
        <GradientContainer>
          <AnswersResolvePanel
            contract={contract}
            onClose={() => setShowResolver(false)}
          />
        </GradientContainer>
      ) : null}
      {!showResolver && !showUnresolver && (
        <>
          {resolutionRating}
          <AnswersPanel
            hideSearch
            selectedAnswerIds={[]}
            contract={contract}
            onAnswerCommentClick={onAnswerCommentClick}
            sort={getDefaultSort(contract)}
            setSort={() => {}}
            query={''}
            setQuery={() => {}}
          />
        </>
      )}
    </>
  )
}

const BinaryChoiceOverview = (props: {
  points: MultiPoints
  contract: CPMMMultiContract
  showResolver: boolean
  resolutionRating?: ReactNode
  setShowResolver: (show: boolean) => void
  chartAnnotations: ChartAnnotation[]
  zoomY?: boolean
}) => {
  const {
    points,
    contract,
    showResolver,
    resolutionRating,
    setShowResolver,
    zoomY,
  } = props

  const [showZoomer, setShowZoomer] = useState(false)
  const { currentTimePeriod, setTimePeriod, maxRange, zoomParams } =
    useTimePicker(contract, () => setShowZoomer(true))

  const answers = contract.answers.map((a) => ({
    ...a,
    prob: getAnswerProbability(contract, a.id),
  }))

  const {
    pointerMode,
    setPointerMode,
    hoveredAnnotation,
    setHoveredAnnotation,
    chartAnnotations,
    enableAdd,
    addIsModAction,
  } = useAnnotateChartTools(contract, props.chartAnnotations)

  const mainAnswer = getMainBinaryMCAnswer(contract)!
  const betPoints = mainAnswer ? props.points[mainAnswer.id] : []
  const leadingAnswer = orderBy(answers, 'prob', 'desc')[0]
  return (
    <>
      {!contract.isResolved && (
        <Row className={clsx('justify-start gap-1 text-xl')}>
          <span style={{ color: getAnswerColor(leadingAnswer) }}>
            {leadingAnswer.text}
          </span>
          <span>{formatPercent(leadingAnswer.prob)}</span>
          {getIsLive(contract) && (
            <Row className="items-center  gap-2 text-base text-red-500">
              <div className="ml-2 h-2 w-2 animate-pulse rounded-full bg-red-500" />
              Live
            </Row>
          )}
        </Row>
      )}
      <Row className="flex-wrap justify-between gap-2">
        {contract.resolution === 'CANCEL' ? (
          <div className="flex items-end gap-2 text-2xl sm:text-3xl">
            <span className="text-base">Resolved</span>
            <CancelLabel />
          </div>
        ) : (
          <div />
        )}
        <Row className="ml-auto flex-wrap items-center justify-end gap-1">
          {enableAdd && (
            <EditChartAnnotationsButton
              pointerMode={pointerMode}
              setPointerMode={setPointerMode}
              modAction={addIsModAction}
            />
          )}
          <TimeRangePicker
            currentTimePeriod={currentTimePeriod}
            setCurrentTimePeriod={setTimePeriod}
            maxRange={maxRange}
            color="indigo"
          />
        </Row>
      </Row>
      {!!Object.keys(points).length && isMultiCpmm(contract) && (
        <SizedContainer
          className={clsx(
            'h-[150px] w-full pb-4 pr-10 sm:h-[250px]',
            showZoomer && 'mb-12'
          )}
        >
          {(w, h) => (
            <MultiBinaryChart
              showZoomer={showZoomer}
              zoomParams={zoomParams}
              width={w}
              height={h}
              betPoints={betPoints}
              contract={contract}
              zoomY={zoomY}
            />
          )}
        </SizedContainer>
      )}
      {chartAnnotations?.length ? (
        <ChartAnnotations
          annotations={chartAnnotations}
          hoveredAnnotation={hoveredAnnotation}
          setHoveredAnnotation={setHoveredAnnotation}
        />
      ) : null}
      {showResolver ? (
        <GradientContainer>
          <AnswersResolvePanel
            contract={contract}
            onClose={() => setShowResolver(false)}
          />
        </GradientContainer>
      ) : (
        <>
          {resolutionRating}
          <BinaryMultiAnswersPanel contract={contract} />
        </>
      )}
    </>
  )
}

export const SimpleMultiOverview = (props: { contract: CPMMMultiContract }) => {
  const contract = useLiveContract(props.contract)
  const user = useUser()
  const defaultSort = getDefaultSort(contract)

  const [sort, setSort] = usePersistentInMemoryState<MultiSort>(
    defaultSort,
    'answer-sort' + contract.id
  )

  const [query, setQuery] = usePersistentInMemoryState(
    '',
    'create-answer-text' + contract.id
  )

  return (
    <>
      <Row className="justify-between gap-2">
        {contract.resolution === 'CANCEL' ? (
          <div className="flex items-end gap-2 text-2xl sm:text-3xl">
            <span className="text-base">Resolved</span>
            <CancelLabel />
          </div>
        ) : (
          <div />
        )}
      </Row>

      <AnswersPanel
        showAll
        contract={contract}
        selectedAnswerIds={[]}
        sort={sort}
        setSort={setSort}
        query={query}
        setQuery={setQuery}
        onAnswerHover={() => null}
        onAnswerClick={() => null}
        floatingSearchClassName={'top-0 pt-2'}
      />

      <UserBetsSummary
        className="border-ink-200 mb-2 mt-2 "
        contract={contract}
        includeSellButton={user}
      />
    </>
  )
}

const PseudoNumericOverview = (props: {
  contract: PseudoNumericContract
  betPoints: HistoryPoint<Partial<Bet>>[]
  resolutionRating?: ReactNode
}) => {
  const { contract, betPoints, resolutionRating } = props
  const [showZoomer, setShowZoomer] = useState(false)
  const { currentTimePeriod, setTimePeriod, maxRange, zoomParams } =
    useTimePicker(contract, () => setShowZoomer(true))
  const user = useUser()

  return (
    <>
      <Row className="flex-wrap items-end justify-between gap-x-4 gap-y-1">
        <Col>
          <PseudoNumericResolutionOrExpectation contract={contract} />
          {resolutionRating}
        </Col>
        <TimeRangePicker
          className="ml-auto"
          currentTimePeriod={currentTimePeriod}
          setCurrentTimePeriod={setTimePeriod}
          maxRange={maxRange}
          color="indigo"
        />
      </Row>
      {betPoints.length > 0 && (
        <SizedContainer className="mb-8 h-[150px] w-full pb-4 pr-10 sm:h-[250px]">
          {(w, h) => (
            <PseudoNumericContractChart
              width={w}
              height={h}
              betPoints={betPoints}
              zoomParams={zoomParams}
              contract={contract}
              showZoomer={showZoomer}
              zoomY
            />
          )}
        </SizedContainer>
      )}

      {user && tradingAllowed(contract) && (
        <BinaryBetPanel contract={contract} />
      )}
    </>
  )
}

const StonkOverview = (props: {
  contract: StonkContract
  betPoints: HistoryPoint<Partial<Bet>>[]
}) => {
  const { contract, betPoints } = props
  const [showZoomer, setShowZoomer] = useState(false)
  const { currentTimePeriod, setTimePeriod, maxRange, zoomParams } =
    useTimePicker(contract, () => setShowZoomer(true))
  const user = useUser()

  return (
    <>
      <Row className="flex-wrap items-end justify-between gap-x-4 gap-y-1">
        <StonkPrice contract={contract} />
        <TimeRangePicker
          className="ml-auto"
          currentTimePeriod={currentTimePeriod}
          setCurrentTimePeriod={setTimePeriod}
          maxRange={maxRange}
          color="green"
        />
      </Row>
      {betPoints.length > 0 && (
        <SizedContainer className="h-[150px] w-full pb-4 pr-10 sm:h-[250px]">
          {(w, h) => (
            <StonkContractChart
              width={w}
              height={h}
              betPoints={betPoints}
              zoomParams={zoomParams}
              showZoomer={showZoomer}
              contract={contract}
            />
          )}
        </SizedContainer>
      )}

      {user && tradingAllowed(contract) && (
        <BinaryBetPanel contract={contract} />
      )}
    </>
  )
}

export function BinaryBetPanel(props: {
  contract: BinaryOrPseudoNumericContract
}) {
  const { contract } = props

  return (
    <Col className="mt-2 w-full">
      <BuyPanel inModal={false} contract={contract} className="bg-canvas-50" />
      {/* Sits right under "Trade placed", where the user just clicked. */}
      <NextMarketPrompt
        contract={contract}
        placement="panel"
        className="mt-2"
      />
    </Col>
  )
}

const BountyPanel = (props: { contract: BountiedQuestionContract }) => {
  const { contract } = props
  const { isAutoBounty } = contract
  if (!isAutoBounty) return null

  const payoutPerHour = getAutoBountyPayoutPerHour(contract)

  return (
    <Col className="border-ink-200 self-start rounded border px-3 py-2">
      <div className="text-ink-700 text-sm">Auto-award enabled</div>
      <Row className="items-baseline gap-1">
        <div className="font-semibold text-teal-700">
          {formatMoney(payoutPerHour)} per hour
        </div>
        <div className="text-ink-700 text-sm">
          paid in proportion to comment likes
        </div>
      </Row>
    </Col>
  )
}

export const useTimePicker = (
  contract: Contract,
  onRescale?: () => void,
  defaultTimePeriod?: Period | 'custom'
) => {
  const [currentTimePeriod, setCurrentTimePeriod] = useState<Period | 'custom'>(
    defaultTimePeriod ?? 'allTime'
  )

  const start = contract.createdTime
  const endRange = getEndDate(contract)
  const end = endRange ?? Date.now()
  const maxRange = end - start

  const zoomParams = useZoom((scale) => {
    onRescale?.()
    if (scale) {
      setCurrentTimePeriod('custom')
    } else {
      setCurrentTimePeriod('allTime')
    }
  })

  const setTimePeriod = (period: Period) => {
    if (period === 'allTime') {
      zoomParams.rescale(null)
    } else {
      const time = periodDurations[period]
      const start = end - time
      zoomParams.rescaleBetween(start, end)
    }

    setCurrentTimePeriod(period)
  }

  return {
    currentTimePeriod,
    setTimePeriod,
    maxRange,
    zoomParams,
    setCustomTimePeriod: setCurrentTimePeriod,
  }
}
