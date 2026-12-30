import {
  arrow,
  autoUpdate,
  flip,
  FloatingArrow,
  FloatingPortal,
  offset,
  shift,
  useClick,
  useDismiss,
  useFloating,
  useFocus,
  useHover,
  useInteractions,
  useRole,
} from '@floating-ui/react'
import { useRef, useState } from 'react'

import { getShouldAnswersSumToOne } from 'common/answer'
import { Contract, CPMMMultiContract, tradingAllowed } from 'common/contract'
import { answerFormat } from 'common/answer-format'
import { showAnswerFormats } from 'web/lib/welcome-rollout'
import { answerFormats } from './answer-format-details'
import { Tooltip } from 'web/components/widgets/tooltip'

export const ANSWER_FORMAT_LABELS_ENABLED = showAnswerFormats

// The label stays after the first visit, including when the chart is hidden.
export function AnswerFormatLabel({
  contract,
}: {
  contract: CPMMMultiContract
}) {
  const format = answerFormat(
    contract.outcomeType,
    contract.answers.length,
    getShouldAnswersSumToOne(contract)
  )
  if (!format) return null
  const { kind, tip } = format
  return (
    <AnswerFormatHelp
      key={contract.id}
      kind={kind}
      showTip={!!tip && contract.token === 'MANA' && tradingAllowed(contract)}
    />
  )
}

function AnswerFormatHelp({
  kind,
  showTip,
}: {
  kind: keyof typeof answerFormats
  showTip: boolean
}) {
  const { title, text, Icon } = answerFormats[kind]
  const arrowRef = useRef<SVGSVGElement>(null)
  const [help, setHelp] = useState<'unseen' | 'open' | 'closed'>('unseen')
  const open = help === 'open'
  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange(next: boolean) {
      // The first-visit guide already shows this exact explanation.
      if (
        next &&
        refs.domReference.current?.hasAttribute('data-welcome-active')
      )
        return
      if (next || open) setHelp(next ? 'open' : 'closed')
    },
    whileElementsMounted: autoUpdate,
    placement: 'bottom-start',
    middleware: [
      offset(10),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      arrow({ element: arrowRef, padding: 12 }),
    ],
  })
  const { getReferenceProps, getFloatingProps } = useInteractions([
    useHover(context, { mouseOnly: true, delay: { open: 150 } }),
    useFocus(context),
    useClick(context),
    useDismiss(context, { ancestorScroll: true }),
    useRole(context, { role: 'tooltip' }),
  ])

  // Chart controls vary with the market and viewer. Use the space they
  // leave, so neither the name nor the controls need to wrap for the label.
  return (
    <div className="flex min-w-[40px] flex-1 items-center [container-type:inline-size]">
      <button
        type="button"
        ref={refs.setReference}
        aria-label={title}
        data-welcome-tip={showTip ? kind : undefined}
        data-welcome-read={showTip && help !== 'unseen' ? '' : undefined}
        className="text-ink-600 hover:text-ink-800 focus-visible:ring-primary-500 focus-visible:ring-offset-canvas-0 -ml-1.5 inline-flex min-h-[40px] min-w-[40px] items-center gap-1.5 whitespace-nowrap px-1.5 text-xs font-normal underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-offset-2"
        {...getReferenceProps()}
      >
        <Icon aria-hidden className="h-4 w-4 shrink-0" />
        <span className="hidden [@container(min-width:10rem)]:inline">
          {title}
        </span>
      </button>
      {open && (
        <FloatingPortal>
          <div
            ref={refs.setFloating}
            style={floatingStyles}
            className="bg-ink-700 text-ink-0 z-[70] w-72 max-w-[calc(100vw-1rem)] rounded-lg px-3 py-2 text-sm leading-5 shadow-lg"
            {...getFloatingProps()}
          >
            <FloatingArrow
              ref={arrowRef}
              context={context}
              width={12}
              height={6}
              className="fill-ink-700"
            />
            <div className="font-semibold">{title}</div>
            {text}
          </div>
        </FloatingPortal>
      )}
    </div>
  )
}

// A passive part of the market link. Tapping it still opens the question.
export function BrowseAnswerIcon({ contract }: { contract: Contract }) {
  if (
    !ANSWER_FORMAT_LABELS_ENABLED ||
    contract.outcomeType !== 'MULTIPLE_CHOICE'
  )
    return null
  const format = answerFormat(
    contract.outcomeType,
    contract.answers.length,
    getShouldAnswersSumToOne(contract)
  )
  if (!format) return null
  const { title, hint, Icon } = answerFormats[format.kind]
  const label = title + ' · ' + hint
  return (
    <Tooltip
      text={label}
      noTap
      className="ml-auto inline-flex shrink-0 self-start"
    >
      <span
        role="img"
        aria-label={label}
        className="text-ink-500 inline-flex h-5 w-5 items-center justify-center"
      >
        <Icon aria-hidden className="h-4 w-4" />
      </span>
    </Tooltip>
  )
}
