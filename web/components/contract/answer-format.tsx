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
import clsx from 'clsx'
import { useRef, useState } from 'react'
import { BsUiChecksGrid } from 'react-icons/bs'
import { LuListChecks } from 'react-icons/lu'

import { Contract, CPMMMultiContract, tradingAllowed } from 'common/contract'
import { answerFormat, WELCOME_V3_ENABLED } from 'common/onboarding'
import { Tooltip } from 'web/components/widgets/tooltip'

export const answerFormats = {
  linked: {
    title: 'Linked answers',
    tone: 'bg-primary-500/10 text-primary-700',
    hint: 'Chances total 100%',
    text: 'There can only be one correct answer, so answer odds must total 100%',
    Icon: BsUiChecksGrid,
  },
  independent: {
    title: 'Independent answers',
    tone: 'bg-teal-600/10 text-teal-700',
    hint: 'No fixed total',
    text: 'There can be multiple right answers, so each answer can resolve YES or NO independently',
    Icon: LuListChecks,
  },
}

// The label stays after the first visit, including when the chart is hidden.
export function AnswerFormatLabel({
  contract,
}: {
  contract: CPMMMultiContract
}) {
  const format = answerFormat(
    contract.outcomeType,
    contract.answers.length,
    contract.shouldAnswersSumToOne
  )
  if (!format) return null
  const { kind, tip } = format
  return (
    <AnswerBadge
      key={contract.id}
      kind={kind}
      showTip={!!tip && contract.token === 'MANA' && tradingAllowed(contract)}
    />
  )
}

function AnswerBadge({
  kind,
  showTip,
}: {
  kind: keyof typeof answerFormats
  showTip: boolean
}) {
  const { title, text, tone, Icon } = answerFormats[kind]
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
    useHover(context, { mouseOnly: true }),
    useFocus(context),
    useClick(context),
    useDismiss(context, { ancestorScroll: true }),
    useRole(context, { role: 'tooltip' }),
  ])

  return (
    <>
      <button
        type="button"
        ref={refs.setReference}
        data-welcome-tip={showTip ? kind : undefined}
        data-welcome-read={showTip && help !== 'unseen' ? '' : undefined}
        className={clsx(
          'focus-visible:ring-primary-500 inline-flex items-center gap-1.5 self-center rounded-md px-2 py-1.5 text-xs font-semibold outline-none focus-visible:ring-2 focus-visible:ring-offset-2',
          tone
        )}
        {...getReferenceProps()}
      >
        <Icon aria-hidden className="h-4 w-4" />
        {title}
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
            {text}
          </div>
        </FloatingPortal>
      )}
    </>
  )
}

// A passive part of the market link. Tapping it still opens the question.
export function BrowseAnswerIcon({ contract }: { contract: Contract }) {
  if (!WELCOME_V3_ENABLED || contract.outcomeType !== 'MULTIPLE_CHOICE')
    return null
  const format = answerFormat(
    contract.outcomeType,
    contract.answers.length,
    contract.shouldAnswersSumToOne
  )
  if (!format) return null
  const { title, hint, tone, Icon } = answerFormats[format.kind]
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
        className={clsx(
          'inline-flex h-6 w-6 items-center justify-center rounded-md',
          tone
        )}
      >
        <Icon aria-hidden className="h-4 w-4" />
      </span>
    </Tooltip>
  )
}
