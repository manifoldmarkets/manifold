import { LinkIcon } from '@heroicons/react/solid'
import { ReactNode, useMemo, useState } from 'react'
import { Contract, contractPath, isMultiCpmm } from 'common/contract'
import {
  getConditionOutcomeLabel,
  getConditionStatus,
  StoredMarketCondition,
} from 'common/conditional-market'
import {
  getAnswerProbability,
  getInitialProbability,
  getProbability,
} from 'common/calculate'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { Checkbox } from 'web/components/widgets/checkbox'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useLiveContract } from 'web/hooks/use-contract'

import { ConditionOverlayContext } from './condition-overlay-context'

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

export function ConditionalMarketRule(props: {
  contract: Contract
  source?: Contract
  placement: 'header' | 'description'
}) {
  const { contract, source, placement } = props
  if (!contract.condition) return null
  if (source && placement === 'header') {
    return <LiveConditionalRule {...props} source={source} />
  }
  return <ConditionalRule {...props} />
}

function LiveConditionalRule(props: {
  contract: Contract
  source: Contract
  placement: 'header' | 'description'
}) {
  const source = useLiveContract(props.source)
  return <ConditionalRule {...props} source={source} />
}

function ConditionalRule(props: {
  contract: Contract
  source?: Contract
  placement: 'header' | 'description'
}) {
  const { contract, source, placement } = props
  const condition = contract.condition
  if (!condition) return null
  const displaySource = source ?? condition.source
  const outcomeLabel = getConditionOutcomeLabel(source, condition)
  const status = source ? getConditionStatus(source, condition) : undefined
  return (
    <Col
      className={
        placement === 'header'
          ? 'border-primary-300 bg-canvas-50 mt-2 gap-1 rounded-lg border px-3 py-2.5'
          : 'border-ink-200 bg-canvas-50 mb-3 gap-1 rounded-lg border px-3 py-3'
      }
    >
      <Row className="items-center gap-1.5">
        <LinkIcon className="text-primary-600 h-4 w-4 shrink-0" />
        <span className="text-primary-700 text-sm font-semibold">
          {placement === 'header'
            ? 'Conditional market'
            : 'Resolution condition'}
        </span>
        {placement === 'header' && (
          <span className="text-ink-500 ml-auto text-xs">
            {contract.conditionCancelled || status === 'failed'
              ? 'Condition failed'
              : status === 'met'
              ? 'Condition met'
              : 'Awaiting source resolution'}
          </span>
        )}
      </Row>
      <div className="text-ink-900 text-sm leading-relaxed">
        Only resolves normally if{' '}
        {displaySource ? (
          <a
            href={contractPath(displaySource)}
            className="text-primary-700 font-semibold hover:underline"
          >
            {displaySource.question}
          </a>
        ) : (
          <span className="font-semibold">the source market</span>
        )}{' '}
        resolves to <span className="font-bold">{outcomeLabel}</span>.{' '}
        Otherwise, this market automatically resolves{' '}
        <span className="font-bold">N/A</span>.
      </div>
      {placement === 'description' && (
        <span className="text-ink-500 text-xs">
          If the source resolution is undone, any dependent resolution is undone
          as well.
        </span>
      )}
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
  if (contract.condition.outcome === 'CANCEL') {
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
    <ConditionDetails
      initial={source}
      condition={contract.condition}
      child={contract}
    >
      {children}
    </ConditionDetails>
  )
}

function ConditionDetails(props: {
  initial: Contract
  condition: StoredMarketCondition
  child: Contract
  children: ReactNode
}) {
  const { condition, child, children } = props
  const source = useLiveContract(props.initial)
  const [overlay, setOverlay] = useState(false)
  const status = getConditionStatus(source, condition)
  const answerId =
    condition.answerId ?? (isMultiCpmm(source) ? condition.outcome : undefined)
  const invert = condition.outcome === 'NO'
  const beforeTime = useMemo(() => Date.now(), [source.id])
  const { data: bets, error } = useAPIGetter(
    'bet-points',
    {
      contractId: source.id,
      answerId,
      afterTime: source.createdTime - 1,
      beforeTime,
      limit: 5000,
      includeZeroShareRedemptions: true,
    },
    undefined,
    undefined,
    overlay && source.visibility === 'public'
  )
  const points = useMemo(() => {
    if (!overlay || !bets || source.visibility !== 'public') return undefined
    const ordered = [...bets].sort((a, b) => a.createdTime - b.createdTime)
    const probability =
      isMultiCpmm(source) && answerId
        ? getAnswerProbability(source, answerId)
        : source.outcomeType === 'BINARY'
        ? getProbability(source)
        : 0
    const initial =
      ordered[0]?.probBefore ??
      (source.outcomeType === 'BINARY'
        ? getInitialProbability(source)
        : probability)
    const transform = (p: number) => (invert ? 1 - p : p)
    const history = [
      { x: source.createdTime, y: transform(initial) },
      ...ordered.map((b) => ({ x: b.createdTime, y: transform(b.probAfter) })),
    ]
    const answer = isMultiCpmm(source)
      ? source.answers.find((a) => a.id === answerId)
      : undefined
    const end = answer?.resolutionTime ?? source.resolutionTime ?? Date.now()
    const last =
      status === 'met'
        ? 1
        : status === 'failed' && source.resolution !== 'CANCEL'
        ? 0
        : transform(probability)
    history.push(
      { x: end, y: last },
      { x: Math.max(end, child.resolutionTime ?? Date.now()), y: last }
    )
    return history
  }, [overlay, bets, source, answerId, invert, status, child.resolutionTime])
  return (
    <ConditionOverlayContext.Provider value={points}>
      <Row className="flex-wrap items-center gap-x-3 gap-y-1">
        <Checkbox
          label="Overlay source probability"
          checked={overlay}
          toggle={setOverlay}
          className="text-xs"
          disabled={source.visibility !== 'public'}
        />
        {overlay && (
          <span className="text-ink-500 text-xs">
            {error
              ? 'Could not load source chart.'
              : !bets
              ? 'Loading source chart…'
              : 'Dashed indigo line: required outcome probability'}
          </span>
        )}
      </Row>
      {children}
    </ConditionOverlayContext.Provider>
  )
}
