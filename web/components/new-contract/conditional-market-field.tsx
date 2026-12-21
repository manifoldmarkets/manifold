import { LinkIcon, XIcon } from '@heroicons/react/solid'
import { QuestionMarkCircleIcon } from '@heroicons/react/outline'
import { useState } from 'react'
import { toast } from 'react-hot-toast'
import { Contract, contractPath, isMultiCpmm } from 'common/contract'
import {
  getConditionOptions,
  getConditionStatus,
  MarketCondition,
} from 'common/conditional-market'
import { SelectMarkets } from 'web/components/contract-select-modal'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { Modal } from 'web/components/layout/modal'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { api } from 'web/lib/api/api'
import { ChoicesToggleGroup } from 'web/components/widgets/choices-toggle-group'
import { Tooltip } from 'web/components/widgets/tooltip'

export function ConditionalMarketField(props: {
  condition?: MarketCondition
  onChange: (condition: MarketCondition | undefined) => void
}) {
  const { condition, onChange } = props
  const [picking, setPicking] = useState(false)
  const [picked, setPicked] = useState<Contract>()
  const { data } = useAPIGetter(
    'markets-by-ids',
    { ids: condition ? [condition.contractId] : [] },
    undefined,
    `create-condition-${condition?.contractId ?? 'none'}`,
    !!condition
  )
  const source =
    picked?.id === condition?.contractId
      ? picked
      : data?.find((c) => c.id === condition?.contractId)
  const options = source
    ? getConditionOptions(source).filter(
        (option) =>
          getConditionStatus(source, { contractId: source.id, ...option }) ===
          'pending'
      )
    : []
  const selected = options.findIndex(
    (o) =>
      o.outcome === condition?.outcome && o.answerId === condition?.answerId
  )

  const independent =
    source && isMultiCpmm(source) && !source.shouldAnswersSumToOne
  const availableAnswers =
    independent && isMultiCpmm(source)
      ? source.answers.filter((answer) =>
          options.some((option) => option.answerId === answer.id)
        )
      : []
  const answerOptions = independent
    ? options.filter((option) => option.answerId === condition?.answerId)
    : []

  async function pick(contracts: Contract[]) {
    const selectedMarket = contracts[0]
    if (!selectedMarket) return
    // Search results can omit answers. Get the full market before selecting an outcome.
    const market = await api('markets-by-ids', { ids: [selectedMarket.id] })
      .then((markets) =>
        markets.find((market) => market.id === selectedMarket.id)
      )
      .catch(() => undefined)
    if (!market) {
      toast.error('Could not load the market. Please try again.')
      return
    }
    const first = getConditionOptions(market).find(
      (option) =>
        getConditionStatus(market, { contractId: market.id, ...option }) ===
        'pending'
    )
    if (
      !first ||
      market.deleted ||
      market.visibility !== 'public' ||
      market.token !== 'MANA'
    ) {
      toast.error('Choose a public mana market with an unresolved outcome.')
      return
    }
    setPicked(market)
    onChange({
      contractId: market.id,
      outcome: first.outcome,
      answerId: first.answerId,
    })
    setPicking(false)
  }

  return (
    <>
      {condition ? (
        <Col className="border-ink-200 bg-canvas-0 w-full gap-2 rounded-lg border px-3 py-2.5">
          <Row className="items-start gap-2">
            <LinkIcon className="text-ink-400 mt-0.5 h-4 w-4 shrink-0" />
            <Col className="min-w-0 flex-1 gap-0.5">
              <Row className="text-ink-500 items-center gap-1 text-xs">
                Conditional on <ConditionalHelp />
              </Row>
              {source ? (
                <a
                  href={contractPath(source)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-ink-900 hover:text-primary-700 text-sm font-medium"
                >
                  {source.question}
                </a>
              ) : (
                <span className="text-ink-500 text-sm">
                  Loading source market…
                </span>
              )}
            </Col>
            <button
              type="button"
              onClick={() => setPicking(true)}
              className="text-primary-700 hover:bg-primary-50 rounded px-1.5 py-0.5 text-xs font-medium"
            >
              Change
            </button>
            <button
              type="button"
              aria-label="Remove condition"
              onClick={() => {
                setPicked(undefined)
                onChange(undefined)
              }}
              className="text-ink-400 hover:text-ink-700 rounded p-0.5"
            >
              <XIcon className="h-4 w-4" />
            </button>
          </Row>
          <Col className="gap-1">
            {independent && availableAnswers.length > 0 && (
              <>
                <span className="text-ink-700 text-sm font-medium">
                  {source.outcomeType === 'DATE'
                    ? 'Date outcome'
                    : source.outcomeType === 'MULTI_NUMERIC'
                    ? 'Numeric outcome'
                    : 'Answer'}
                </span>
                <ChoicesToggleGroup
                  ariaLabel="Choose a conditional answer"
                  currentChoice={condition.answerId}
                  choicesMap={Object.fromEntries(
                    availableAnswers.map((answer, index) => [
                      availableAnswers.some(
                        (other, otherIndex) =>
                          otherIndex !== index && other.text === answer.text
                      )
                        ? `${answer.text} (${index + 1})`
                        : answer.text,
                      answer.id,
                    ])
                  )}
                  setChoice={(value) => {
                    const option =
                      options.find(
                        (option) =>
                          option.answerId === value &&
                          option.outcome === condition.outcome
                      ) ?? options.find((option) => option.answerId === value)
                    if (option && source)
                      onChange({
                        contractId: source.id,
                        outcome: option.outcome,
                        answerId: option.answerId,
                      })
                  }}
                  className="max-h-48 w-full flex-col overflow-y-auto"
                  toggleClassName="!px-3 !py-1.5 text-left"
                />
              </>
            )}
            <span className="text-ink-700 text-sm font-medium">
              Required resolution
            </span>
            {independent && answerOptions.length ? (
              <ChoicesToggleGroup
                ariaLabel="Required source resolution"
                currentChoice={condition.outcome}
                choicesMap={Object.fromEntries(
                  answerOptions.map((option) => [
                    option.outcome === 'CANCEL' ? 'N/A' : option.outcome,
                    option.outcome,
                  ])
                )}
                setChoice={(value) =>
                  onChange({ ...condition, outcome: String(value) })
                }
                className="w-fit"
                toggleClassName="!px-3 !py-1.5 text-sm text-left"
              />
            ) : !independent && options.length ? (
              <ChoicesToggleGroup
                ariaLabel="Required source resolution"
                currentChoice={selected === -1 ? undefined : selected}
                choicesMap={Object.fromEntries(
                  options.map((option, index) => [
                    options.some(
                      (other, otherIndex) =>
                        otherIndex !== index && other.label === option.label
                    )
                      ? `${option.label} (${index + 1})`
                      : option.label,
                    index,
                  ])
                )}
                setChoice={(value) => {
                  const option = options[Number(value)]
                  if (source && option)
                    onChange({
                      contractId: source.id,
                      outcome: option.outcome,
                      answerId: option.answerId,
                    })
                }}
                className={
                  source?.outcomeType === 'BINARY'
                    ? 'w-fit'
                    : 'max-h-48 w-full flex-col overflow-y-auto'
                }
                toggleClassName="!px-3 !py-1.5 text-sm text-left"
              />
            ) : (
              <span className="text-ink-500 text-xs">
                No unresolved outcomes available.
              </span>
            )}
          </Col>
          <span className="text-ink-500 text-xs">
            This market resolves N/A automatically if the condition fails.
          </span>
        </Col>
      ) : (
        <Row className="items-center gap-1">
          <button
            type="button"
            onClick={() => setPicking(true)}
            className="text-ink-500 hover:text-primary-700 border-ink-200 hover:border-primary-300 flex w-fit items-center gap-1.5 rounded-md border border-dashed px-2.5 py-1.5 text-xs font-medium"
          >
            <LinkIcon className="h-3.5 w-3.5" /> Make conditional
          </button>
          <ConditionalHelp />
        </Row>
      )}
      <Modal open={picking} setOpen={setPicking} size="lg">
        <Col className="bg-canvas-0 gap-2 rounded-md p-4">
          <span className="text-ink-900 text-base font-semibold">
            Choose a source market
          </span>
          <span className="text-ink-500 text-sm">
            Select a binary, multiple choice, set, numeric, or date market whose
            outcome is required for yours to resolve.
          </span>
          <SelectMarkets
            maxSelections={1}
            publicOnly
            submitLabel={() => 'Select'}
            onSubmit={pick}
            onCancel={() => setPicking(false)}
          />
        </Col>
      </Modal>
    </>
  )
}

function ConditionalHelp() {
  return (
    <Tooltip
      text="A conditional market only resolves normally if the source market resolves to the selected outcome. If the condition fails, this market automatically resolves N/A. If the source is unresolved, the dependent resolution is undone."
      showOnFocus
    >
      <button
        type="button"
        aria-label="How conditional markets work"
        className="text-ink-400 hover:text-ink-700 flex items-center"
      >
        <QuestionMarkCircleIcon className="h-4 w-4" />
      </button>
    </Tooltip>
  )
}
