import { LinkIcon } from '@heroicons/react/solid'
import { ReactNode, useMemo, useState } from 'react'
import { Contract, contractPath, isMultiCpmm } from 'common/contract'
import {
  getConditionOptions,
  getConditionStatus,
  MarketCondition,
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

export function ConditionalMarketInfo(props: {
  contract: Contract
  children: ReactNode
}) {
  const { contract, children } = props
  const condition = contract.condition
  const { data, error } = useAPIGetter(
    'markets-by-ids',
    { ids: condition ? [condition.contractId] : [] },
    undefined,
    undefined,
    !!condition
  )
  const source = data?.find((c) => c.id === condition?.contractId)
  if (!condition) return <>{children}</>
  if (!source)
    return (
      <>
        <div className="border-ink-200 text-ink-500 rounded-lg border p-3 text-sm">
          Conditional on another market ·{' '}
          {contract.conditionCancelled
            ? 'Resolved N/A'
            : error || data
            ? 'Source unavailable'
            : 'Loading source…'}
        </div>
        {children}
      </>
    )
  return (
    <ConditionDetails initial={source} condition={condition} child={contract}>
      {children}
    </ConditionDetails>
  )
}

function ConditionDetails(props: {
  initial: Contract
  condition: MarketCondition
  child: Contract
  children: ReactNode
}) {
  const { condition, child, children } = props
  const source = useLiveContract(props.initial)
  const [overlay, setOverlay] = useState(false)
  const status = getConditionStatus(source, condition)
  const outcome = getConditionOptions(source).find(
    (o) => o.outcome === condition.outcome && o.answerId === condition.answerId
  )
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
      <Col className="border-ink-200 bg-canvas-0 gap-2 rounded-lg border p-3">
        <Row className="items-start gap-2">
          <LinkIcon className="text-primary-600 mt-0.5 h-5 w-5 shrink-0" />
          <Col className="min-w-0 flex-1 gap-0.5">
            <span className="text-ink-500 text-xs font-semibold">
              Conditional on
            </span>
            <a
              href={contractPath(source)}
              className="text-primary-700 hover:underline font-semibold"
            >
              {source.question}
            </a>
            <span className="text-ink-700 text-sm">
              Required outcome: <b>{outcome?.label ?? condition.outcome}</b>
            </span>
            <span className="text-ink-500 text-xs">
              {status === 'pending'
                ? 'Resolves N/A if this outcome does not occur.'
                : status === 'met'
                ? 'Condition met'
                : 'Condition failed · resolves N/A'}
            </span>
          </Col>
        </Row>
        <Checkbox
          label="Overlay source probability"
          checked={overlay}
          toggle={setOverlay}
          className="text-xs"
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
      </Col>
      {children}
    </ConditionOverlayContext.Provider>
  )
}
