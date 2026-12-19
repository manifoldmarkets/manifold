import { LinkIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { ReactNode, useEffect, useMemo, useState } from 'react'
import { getBetPointsBetween } from 'common/bets'
import { getEndDate } from '../charts/helpers'
import { HistoryPoint } from 'common/chart'
import {
  Contract,
  contractPath,
  isMultiCpmm,
  renderResolution,
} from 'common/contract'
import {
  getConditionOutcomeLabel,
  getConditionStatus,
  StoredMarketCondition,
} from 'common/conditional-market'
import { getAnswerProbability, getProbability } from 'common/calculate'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { Checkbox } from 'web/components/widgets/checkbox'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useLiveContract } from 'web/hooks/use-contract'

import { ConditionOverlayContext } from './condition-overlay-context'
import { getTextColor } from './text-color'

export function useConditionalSource(contract: Contract) {
  const condition = contract.condition
  const { data } = useAPIGetter(
    'markets-by-ids',
    { ids: condition ? [condition.contractId] : [] },
    undefined,
    undefined,
    !!condition
  )
  return data?.find((c) => c.id === condition?.contractId)
}

function getConditionResolution(
  source: Contract,
  condition: StoredMarketCondition
) {
  const answer =
    condition.answerId && isMultiCpmm(source)
      ? source.answers.find((a) => a.id === condition.answerId)
      : undefined
  const outcome =
    answer?.resolution ?? (source.isResolved ? source.resolution : undefined)
  const time = answer?.resolutionTime ?? source.resolutionTime
  if (!outcome || time === undefined) return undefined
  const label =
    isMultiCpmm(source) && !condition.answerId && outcome !== 'CANCEL'
      ? source.answers.find(
          (a) => source.resolutions?.[a.id] === 100 || a.id === outcome
        )?.text ?? 'Multiple outcomes'
      : renderResolution(
          outcome,
          answer?.resolutionProbability ?? source.resolutionProbability
        )
  return { outcome, time, label }
}

export function ConditionalMarketRule(props: {
  contract: Contract
  source?: Contract
}) {
  const { contract, source } = props
  if (!contract.condition) return null
  if (source) {
    return <LiveConditionalRule {...props} source={source} />
  }
  return <ConditionalRule {...props} />
}

function LiveConditionalRule(props: { contract: Contract; source: Contract }) {
  const source = useLiveContract(props.source)
  return <ConditionalRule {...props} source={source} />
}

function ConditionalRule(props: { contract: Contract; source?: Contract }) {
  const { contract, source } = props
  const condition = contract.condition
  if (!condition) return null
  const displaySource = source ?? condition.source
  const outcomeLabel = getConditionOutcomeLabel(source, condition)
  const status = source ? getConditionStatus(source, condition) : undefined
  const resolution = source && getConditionResolution(source, condition)
  const failed = contract.conditionCancelled || status === 'failed'
  const met = status === 'met'
  const sourceLink = displaySource ? (
    <a
      href={contractPath(displaySource)}
      className="text-primary-700 font-semibold hover:underline"
    >
      {displaySource.question}
    </a>
  ) : (
    <span className="font-semibold">the source market</span>
  )
  return (
    <Col className="border-primary-300 bg-canvas-50 mt-2 gap-1 rounded-lg border px-3 py-2.5">
      <Row className="items-center gap-1.5">
        <LinkIcon className="text-primary-600 h-4 w-4 shrink-0" />
        <span className="text-primary-700 text-sm font-semibold">
          Conditional market
        </span>
        <span
          className={clsx(
            'ml-auto text-right font-semibold',
            resolution ? 'text-sm' : 'text-xs',
            resolution
              ? getTextColor({ resolution: resolution.outcome })
              : 'text-ink-500'
          )}
        >
          {resolution
            ? `Resolved ${resolution.label}`
            : failed
            ? 'Condition failed'
            : 'Awaiting source resolution'}
        </span>
      </Row>
      <div className="text-ink-900 text-sm leading-relaxed">
        {failed ? (
          <>
            The condition that {sourceLink} resolves to <b>{outcomeLabel}</b>{' '}
            has failed, so this market{' '}
            {contract.isResolved ? 'resolved' : 'resolves'} <b>N/A</b>.
          </>
        ) : met ? (
          <>
            {sourceLink} resolved to <b>{outcomeLabel}</b>. The condition has
            been met, so this market resolves normally.
          </>
        ) : (
          <>
            Only resolves normally if {sourceLink} resolves to{' '}
            <b>{outcomeLabel}</b>. Otherwise, this market automatically resolves{' '}
            <b>N/A</b>.
          </>
        )}
      </div>
    </Col>
  )
}

export function ConditionalMarketInfo(props: {
  contract: Contract
  source?: Contract
  children: ReactNode
}) {
  const { contract, source, children } = props
  if (!contract.condition || !source) return <>{children}</>
  if (
    contract.condition.outcome === 'CANCEL' &&
    isMultiCpmm(source) &&
    !contract.condition.answerId
  ) {
    return (
      <>
        <span className="text-ink-500 text-xs">
          N/A is a cancellation outcome and has no traded probability to
          overlay.
        </span>
        {children}
      </>
    )
  }
  return (
    <ConditionDetails initial={source} condition={contract.condition}>
      {children}
    </ConditionDetails>
  )
}

function ConditionDetails(props: {
  initial: Contract
  condition: StoredMarketCondition
  children: ReactNode
}) {
  const { condition, children } = props
  const source = useLiveContract(props.initial)
  const [overlay, setOverlay] = useState(false)
  const answerId =
    condition.answerId ?? (isMultiCpmm(source) ? condition.outcome : undefined)
  const answer = isMultiCpmm(source)
    ? source.answers.find((a) => a.id === answerId)
    : undefined
  const resolution = getConditionResolution(source, condition)
  const [history, setHistory] = useState<HistoryPoint[]>()
  const [error, setError] = useState(false)

  useEffect(() => {
    if (
      !overlay ||
      source.visibility !== 'public' ||
      !(source.outcomeType === 'BINARY' || isMultiCpmm(source))
    )
      return
    let active = true
    setError(false)
    getBetPointsBetween(source, {
      afterTime: source.createdTime,
      beforeTime: Math.max(source.lastBetTime ?? 0, Date.now()) + 1,
      filterRedemptions: source.outcomeType === 'BINARY',
      includeZeroShareRedemptions: isMultiCpmm(source),
      limit: 5000,
    })
      .then((points) => {
        if (active)
          setHistory(
            points.filter((p) =>
              answerId ? p.answerId === answerId : !p.answerId
            )
          )
      })
      .catch(() => {
        if (active) setError(true)
      })
    return () => {
      active = false
    }
  }, [overlay, source, answerId])

  const points = useMemo(() => {
    if (!overlay || !history || source.visibility !== 'public') return undefined
    const probability =
      isMultiCpmm(source) && answerId
        ? source.shouldAnswersSumToOne &&
          source.isResolved &&
          source.resolutions
          ? (source.resolutions[answerId] ?? 0) / 100
          : getAnswerProbability(source, answerId)
        : source.outcomeType === 'BINARY'
        ? source.resolution === 'YES'
          ? 1
          : source.resolution === 'NO'
          ? 0
          : source.resolution === 'MKT'
          ? source.resolutionProbability ?? getProbability(source)
          : getProbability(source)
        : undefined
    if (probability === undefined) return undefined
    const ordered = [...history].sort((a, b) => a.x - b.x)
    const end =
      resolution?.time ??
      getEndDate(source) ??
      Math.max(Date.now(), ordered[ordered.length - 1]?.x ?? 0)
    return [
      ...ordered,
      { x: Math.max(end, ordered[ordered.length - 1]?.x ?? 0), y: probability },
    ]
  }, [overlay, history, source, answerId, resolution?.time])

  return (
    <ConditionOverlayContext.Provider
      value={{
        points,
        resolution: resolution && {
          time: resolution.time,
          label: resolution.label,
        },
      }}
    >
      <Row className="flex-wrap items-center gap-x-3 gap-y-1">
        <Checkbox
          label="Overlay source graph"
          checked={overlay}
          toggle={setOverlay}
          className="text-xs"
          disabled={source.visibility !== 'public'}
        />
        {overlay && (
          <span className="text-ink-500 text-xs">
            {error
              ? 'Could not load source chart.'
              : !history
              ? 'Loading source chart…'
              : answer
              ? `Dashed indigo line: ${answer.text} (source market)`
              : 'Dashed indigo line: source market YES probability'}
          </span>
        )}
      </Row>
      {children}
    </ConditionOverlayContext.Provider>
  )
}
