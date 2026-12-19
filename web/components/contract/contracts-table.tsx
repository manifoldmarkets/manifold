import { EyeOffIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { getDisplayProbability } from 'common/calculate'
import {
  clampChange,
  Contract,
  contractPath,
  dayProbChange,
} from 'common/contract'
import { getMaxSharesOutcome } from 'common/contract-metric'
import {
  ENV_CONFIG,
  SPICE_MARKET_TOOLTIP,
  SWEEPIES_MARKET_TOOLTIP,
} from 'common/envs/constants'
import { getFormattedExpectedDate } from 'common/multi-date'
import { getFormattedExpectedValue } from 'common/multi-numeric'
import {
  formatPrice as formatPerpPrice,
  inferPriceDecimals as inferPerpPriceDecimals,
} from 'common/perps/format'
import { getFormattedMappedValue } from 'common/pseudo-numeric'
import { Answer } from 'common/src/answer'
import { getFormattedNumberExpectedValue } from 'common/src/number'
import { formatMoney, formatPercentShort } from 'common/util/format'
import { removeEmojis } from 'common/util/string'
import Link from 'next/link'
import { FaArrowDown, FaArrowUp } from 'react-icons/fa6'
import { useLiveContract } from 'web/hooks/use-contract'
import { useSavedContractMetrics } from 'web/hooks/use-saved-contract-metrics'
import { useUser } from 'web/hooks/use-user'
import { track } from 'web/lib/service/analytics'
import { SpiceCoin } from 'web/public/custom-components/spiceCoin'
import { SweepiesCoin } from 'web/public/custom-components/sweepiesCoin'
import { ContractMinibar } from '../charts/minibar'
import { Col } from '../layout/col'
import { Row } from '../layout/row'
import { marketTipProps } from '../onboarding/market-tip'
import { BinaryContractOutcomeLabel } from '../outcome-label'
import { BrowseAnswerIcon } from './answer-format'
import { MarketTitleLabel } from './market-title-label'
import { UserHovercard } from '../user/user-hovercard'
import { Avatar } from '../widgets/avatar'
import { Tooltip } from '../widgets/tooltip'
import {
  actionColumn,
  boostedColumn,
  ColumnFormat,
  liquidityColumn,
  probColumn,
  traderColumn,
} from './contract-table-col-formats'
import { getTextColor } from './text-color'

export function ContractsTable(props: {
  contracts: Contract[]
  onContractClick?: (contract: Contract) => void
  highlightContractIds?: string[]
  columns?: ColumnFormat[]
  hideAvatar?: boolean
  contractAnswers?: { [contractId: string]: Answer[] }
  showPosition?: boolean
  /** Names the surface these rows sit on, so `click browse contract` events
   * can be attributed to a section instead of being indistinguishable from
   * every other ContractsTable on the site. */
  trackingPostfix?: string
}) {
  const {
    contracts,
    onContractClick,
    highlightContractIds,
    columns = [
      boostedColumn,
      traderColumn,
      probColumn,
      liquidityColumn,
      actionColumn,
    ],
    hideAvatar,
    contractAnswers,
    showPosition,
    trackingPostfix,
  } = props

  const user = useUser()

  return (
    <Col className="w-full">
      {showPosition && (
        <>
          {/* Mobile Header: Shows only Value & Profit */}
          <Row className="border-ink-300 text-ink-700 bg-canvas-0 sticky top-[7.8rem] z-10 flex items-center justify-between pb-1 pl-2  sm:hidden">
            <Row className="items-center gap-2">
              <Col className="w-20 text-right">Value</Col>
              <Col className="w-24 text-right">Payout</Col>
            </Row>
            {/* Empty row on the right to balance justify-between */}
            <Row />
          </Row>

          {/* Desktop Header: Shows all position headers + spacer for action columns */}
          <Row className="border-ink-300 text-ink-700 bg-canvas-0 sticky top-[7.8rem] z-10 hidden items-center pb-1 sm:flex">
            {/* Position Headers */}
            <Row className="grid flex-grow grid-cols-4 text-right">
              <Col className="col-span-1">Value</Col>
              <Col className="col-span-1">Profit</Col>
              <Col className="col-span-1">1d Profit</Col>
              <Col className="col-span-1">To win</Col>
            </Row>
            {/* Placeholder for Action Columns space */}
            <Row className="ml-4 shrink-0 justify-end">
              {columns.map((column) => (
                <div
                  key={column.header + '-header-spacer'}
                  className={column.width}
                >
                  &nbsp;
                </div>
              ))}
            </Row>
          </Row>
        </>
      )}
      {contracts.map((contract) => (
        <ContractRow
          key={contract.id}
          contract={contract}
          columns={columns}
          highlighted={highlightContractIds?.includes(contract.id)}
          hideAvatar={hideAvatar}
          faded={
            (isClosed(contract) && contract.creatorId !== user?.id) ||
            contract.isResolved
          }
          onClick={
            onContractClick ? () => onContractClick(contract) : undefined
          }
          answers={contractAnswers?.[contract.id]}
          showPosition={showPosition}
          trackingPostfix={trackingPostfix}
        />
      ))}
    </Col>
  )
}

function PositionRow(props: {
  contract: Contract
  savedMetric: NonNullable<ReturnType<typeof useSavedContractMetrics>>
  columns: ColumnFormat[]
}) {
  const { contract, savedMetric, columns } = props
  const { payout, totalShares = {}, profit, from } = savedMetric
  const dayChange = from?.day.profit ?? 0
  const maxSharesOutcome = getMaxSharesOutcome(savedMetric)
  return (
    <Row className="flex items-center pb-1">
      {/* Position Info */}
      <Row className="text-ink-700 grid flex-grow grid-cols-4 text-right">
        <Col className="col-span-1">{formatMoney(payout)}</Col>
        <Col className="col-span-1">
          {(profit >= 1 ? '+' : profit <= -1 ? '-' : '') +
            formatMoney(Math.abs(profit)).replace('-', '')}
        </Col>
        <Col className="col-span-1">
          {dayChange >= 1 ? '+' : dayChange <= -1 ? '-' : ''}
          {formatMoney(Math.abs(dayChange)).replace('-', '')}
        </Col>
        <Col className="col-span-1">
          <span className="">
            {maxSharesOutcome
              ? formatMoney(totalShares[maxSharesOutcome] ?? 0)
              : 0}{' '}
            {maxSharesOutcome && contract.mechanism === 'cpmm-1' && (
              <span>{maxSharesOutcome}</span>
            )}
          </span>
        </Col>
      </Row>

      {/* Action Columns */}
      <Row className="ml-4 shrink-0 items-center justify-end">
        {columns.map((column) => (
          <div
            key={contract.id + column.header}
            className={clsx('flex', column.width)}
          >
            {column.content({ contract })}
          </div>
        ))}
      </Row>
    </Row>
  )
}

export function ContractRow(props: {
  contract: Contract
  columns: ColumnFormat[]
  highlighted?: boolean
  faded?: boolean
  onClick?: () => void
  hideAvatar?: boolean
  answers?: Answer[]
  showPosition?: boolean
  onTrackClick?: () => void
  trackingPostfix?: string
  compactMobile?: boolean
  showAnswerFormat?: boolean
}) {
  const contract = useLiveContract(props.contract)
  const isPoll = contract.outcomeType === 'POLL'

  const {
    columns,
    hideAvatar,
    highlighted,
    faded,
    onClick,
    answers,
    showPosition,
    onTrackClick,
    trackingPostfix,
    compactMobile,
  } = props

  const savedMetric = useSavedContractMetrics(contract)
  const maxSharesOutcome = getMaxSharesOutcome(savedMetric)
  const columnsComponent = (
    <Row className="items-center justify-end">
      {columns.map((column) => (
        <div
          key={contract.id + column.header + '-mobile'}
          className={clsx(faded && 'text-ink-500', 'flex', column.width)}
        >
          {column.content({ contract })}
        </div>
      ))}
    </Row>
  )

  return (
    <Col data-welcome-row="" className=" w-full sm:mb-0.5">
      <Link
        href={contractPath(contract)}
        {...marketTipProps(contract)}
        onClick={(e) => {
          onTrackClick?.()
          if (!onClick) {
            track('click browse contract', {
              slug: contract.slug,
              contractId: contract.id,
              boosted: contract.boosted,
              section: trackingPostfix,
            })
            return
          }
          onClick()
          e.preventDefault()
        }}
        className={clsx(
          'group/market-row flex w-full flex-col p-2 outline-none transition-colors sm:rounded-md',
          compactMobile ? 'text-sm sm:text-base' : 'text-base',
          highlighted
            ? 'bg-primary-100'
            : 'hover:bg-primary-100 focus-visible:bg-primary-100 active:bg-primary-100'
        )}
      >
        <div className="flex w-full flex-col items-start justify-between gap-1 sm:flex-row sm:gap-0">
          <ContractQuestion
            contract={contract}
            className={clsx(
              'w-full',
              !showPosition && 'sm:w-[calc(100%-12rem)]',
              contract.visibility === 'unlisted' && 'text-ink-600'
            )}
            hideAvatar={hideAvatar}
            showAnswerFormat={props.showAnswerFormat}
            textClassName={
              compactMobile ? 'line-clamp-2 sm:line-clamp-none' : undefined
            }
          />
          {/* Hide normal action columns row on mobile when showing position row */}
          <Row
            className={clsx(
              showPosition
                ? 'hidden'
                : 'w-full items-center justify-end sm:w-fit'
            )}
          >
            {columns.map((column) => (
              <div
                key={contract.id + column.header}
                className={clsx(faded && 'text-ink-500', 'flex', column.width)}
              >
                {isPoll && column.header === 'Liquidity'
                  ? null
                  : column.content({ contract })}
              </div>
            ))}
          </Row>
        </div>
        {answers && answers.length > 0 && (
          <Col className="mb-2 ml-6 mt-1 gap-1 text-sm sm:ml-8">
            {answers.map((answer) => (
              <Row key={answer.id} className="items-center px-2">
                <span className="text-ink-700 mr-1 line-clamp-1">
                  {answer.text}
                </span>
                <span className="text-sm">
                  {formatPercentShort(answer.prob)}
                </span>
                {Math.abs(clampChange(answer.prob, answer.probChanges.day)) >
                  0.02 && (
                  <Row
                    className={clsx(
                      'mx-1 inline-flex items-center rounded-full px-1 align-middle text-xs',
                      answer.probChanges.day > 0
                        ? 'bg-teal-600/10 text-teal-600'
                        : 'text-scarlet-500 bg-scarlet-500/10'
                    )}
                  >
                    {answer.probChanges.day > 0 ? (
                      <FaArrowUp className="mr-0.5 h-2.5 w-2.5" />
                    ) : (
                      <FaArrowDown className="mr-0.5 h-2.5 w-2.5" />
                    )}
                    {Math.abs(
                      Math.round(
                        clampChange(answer.prob, answer.probChanges.day) * 100
                      )
                    )}
                  </Row>
                )}
              </Row>
            ))}
          </Col>
        )}
      </Link>

      {showPosition && savedMetric ? (
        <>
          {/* Mobile view combines value, profit, and action columns in a single row */}
          <Row className="border-ink-300 block items-center justify-between pb-2 pl-2 pt-1 sm:hidden">
            {/* Left Side: Value & Profit */}
            <Row className="text-ink-700 items-center gap-2 text-right">
              <Col className="w-20 shrink-0 ">
                {formatMoney(savedMetric.payout)}
              </Col>
              <Col className="w-24 shrink-0 ">
                <span className="">
                  {maxSharesOutcome
                    ? formatMoney(
                        savedMetric.totalShares[maxSharesOutcome] ?? 0
                      )
                    : 0}{' '}
                  {maxSharesOutcome && contract.mechanism === 'cpmm-1' && (
                    <>
                      <span className="sm:hidden">
                        {maxSharesOutcome.slice(0, 1)}
                      </span>
                      <span className="hidden sm:inline">
                        {maxSharesOutcome}
                      </span>
                    </>
                  )}
                </span>
              </Col>
            </Row>

            {/* Mobile Action Columns */}
            {columnsComponent}
          </Row>

          {/* Desktop View: position row  */}
          <Col className={clsx('hidden sm:block')}>
            <PositionRow
              contract={contract}
              savedMetric={savedMetric!}
              columns={columns}
            />
          </Col>
        </>
      ) : null}
    </Col>
  )
}

export function LoadingContractRow() {
  return (
    <div className="border-ink-200 flex w-full animate-pulse border-b p-2 last:border-none sm:rounded-md sm:border-none">
      <div className="flex w-full flex-col justify-between gap-1 sm:flex-row sm:gap-4">
        <Row className={clsx('sm:w-[calc(100%-12rem] w-full gap-2 sm:gap-4')}>
          <div className="h-6 w-6 rounded-full bg-gray-500" />
          <div className="h-5 grow rounded-full bg-gray-500" />
        </Row>
        <div className="self-end sm:self-start">
          <div className="h-5 w-[175px] rounded-full bg-gray-500" />
        </div>
      </div>
    </div>
  )
}

export function isClosed(contract: Contract) {
  return (
    !!contract.closeTime &&
    contract.closeTime < Date.now() &&
    !contract.isResolved
  )
}

export function ContractStatusLabel(props: {
  contract: Contract
  showProbChange?: boolean
  chanceLabel?: boolean
  className?: string
  width?: string
}) {
  const { contract, showProbChange, chanceLabel, className, width } = props
  const probTextColor = getTextColor(contract)
  const { outcomeType } = contract

  switch (outcomeType) {
    case 'BINARY': {
      return contract.resolution ? (
        <span className={clsx(className, width)}>
          <BinaryContractOutcomeLabel
            contract={contract}
            resolution={contract.resolution}
          />
        </span>
      ) : (
        <span className={clsx(probTextColor, 'whitespace-nowrap', className)}>
          {formatPercentShort(getDisplayProbability(contract))}
          {showProbChange && !!dayProbChange(contract) && (
            <Tooltip text={`1-day probability change`}>
              <Row
                className={clsx(
                  ' mx-1 mb-0.5 inline-flex items-center rounded-full px-1 align-middle text-xs',
                  contract.probChanges.day > 0
                    ? 'bg-teal-600/10 text-teal-600'
                    : 'text-scarlet-500 bg-scarlet-500/10'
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
          {chanceLabel && <span className="text-sm font-normal"> chance</span>}
        </span>
      )
    }
    case 'STONK': {
      const val = getDisplayProbability(contract)
      return (
        <span className={clsx(probTextColor, className)}>
          {ENV_CONFIG.moneyMoniker + getFormattedMappedValue(contract, val)}
        </span>
      )
    }
    case 'PSEUDO_NUMERIC': {
      const val = getDisplayProbability(contract)
      return (
        <span className={clsx(probTextColor, className)}>
          {getFormattedMappedValue(contract, val)}
        </span>
      )
    }
    case 'NUMBER': {
      const val = getFormattedNumberExpectedValue(contract)
      return <span className={clsx(probTextColor, className)}>{val}</span>
    }
    case 'MULTI_NUMERIC': {
      const val = getFormattedExpectedValue(contract, false)
      const longVal = getFormattedExpectedValue(contract)
      return (
        <Tooltip text={longVal}>
          <span className={clsx(probTextColor, className)}>{val}</span>
        </Tooltip>
      )
    }
    case 'DATE': {
      const val = getFormattedExpectedDate(contract, false)
      const longVal = getFormattedExpectedDate(contract)
      return (
        <Tooltip text={longVal}>
          <span className={clsx(probTextColor, className)}>{val}</span>
        </Tooltip>
      )
    }
    case 'MULTIPLE_CHOICE': {
      return <ContractMinibar width={width} contract={contract} />
    }
    case 'QUADRATIC_FUNDING': {
      return <span>RAD</span>
    }
    case 'BOUNTIED_QUESTION': {
      return (
        <span
          className={clsx(
            className,
            contract.bountyLeft == 0 ? 'text-ink-300' : 'text-teal-600'
          )}
        >
          {formatMoney(contract.bountyLeft ?? 0)}
          {chanceLabel && (
            <span
              className={clsx(
                'text-sm font-normal',
                contract.bountyLeft == 0 ? 'text-ink-300' : 'text-ink-500'
              )}
            >
              {' '}
              bounty
            </span>
          )}
        </span>
      )
    }
    case 'POLL': {
      return <span className="text-fuchsia-500/70">POLL</span>
    }
    case 'PERP': {
      const price = Number(contract.oraclePrice)
      // Endpoints that slim contracts may omit oraclePrice; show a dash
      // rather than a fake "0.0000".
      if (!Number.isFinite(price)) {
        return <span className={clsx('text-ink-400', className)}>—</span>
      }
      return (
        <span className={clsx(probTextColor, className)}>
          {formatPerpPrice(price, inferPerpPriceDecimals([price]))}
        </span>
      )
    }
    default:
      return <span>-</span>
  }
}

function ContractQuestion(props: {
  contract: Contract
  className?: string
  hideAvatar?: boolean
  textClassName?: string
  showAnswerFormat?: boolean
}) {
  const { contract, className, hideAvatar, textClassName } = props

  return (
    <Row className={clsx('gap-2 sm:gap-4', className)}>
      {!hideAvatar && (
        <UserHovercard userId={contract.creatorId}>
          <Avatar
            username={contract.creatorUsername}
            avatarUrl={contract.creatorAvatarUrl}
            createdTime={contract.creatorCreatedTime}
            size="xs"
            preventDefault={true}
            className="mt-0.5"
          />
        </UserHovercard>
      )}
      <span
        className={textClassName}
        title={textClassName ? contract.question : undefined}
      >
        {/* <VisibilityIcon contract={contract} /> */}
        {contract.token == 'CASH' && (
          <span>
            <Tooltip
              text={SWEEPIES_MARKET_TOOLTIP}
              className=" relative mr-0.5 inline-flex h-[1em] w-[1.1em] items-baseline"
            >
              <SweepiesCoin className="absolute inset-0 top-[0.2em]" />
            </Tooltip>
          </span>
        )}
        {!!contract.isSpicePayout && (
          <span>
            <Tooltip
              text={SPICE_MARKET_TOOLTIP}
              className=" relative mr-0.5 inline-flex h-[1em] w-[1.1em] items-baseline"
            >
              <SpiceCoin className="absolute inset-0 top-[0.2em]" />
            </Tooltip>
          </span>
        )}
        <VisibilityIcon className="mr-1" contract={contract} />
        <MarketTitleLabel contract={contract} className="mr-1" />
        {removeEmojis(contract.question)}
      </span>
      {props.showAnswerFormat && <BrowseAnswerIcon contract={contract} />}
    </Row>
  )
}

export function VisibilityIcon(props: {
  contract: Contract
  isLarge?: boolean
  className?: string
}) {
  const { contract, isLarge, className } = props
  const iconClassName = clsx(
    isLarge ? 'h-6 w-6' : 'h-4 w-4',
    'inline',
    className
  )

  if (contract.visibility === 'unlisted')
    return (
      <Tooltip text="Not publicly discoverable & not eligible for leagues">
        <EyeOffIcon className={iconClassName} />
      </Tooltip>
    )

  return <></>
}
