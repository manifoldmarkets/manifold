import { ChevronDownIcon, XCircleIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { MultiSort } from 'common/answer'
import { MultiContract, SORTS } from 'common/contract'
import { getAnswerCostFromLiquidity } from 'common/tier'
import { useLayoutEffect, useRef, useState } from 'react'
import { FaSearch } from 'react-icons/fa'
import toast from 'react-hot-toast'
import { api, APIError } from 'web/lib/api/api'
import { withTracking } from 'web/lib/service/analytics'
import { Button } from '../buttons/button'
import DropdownMenu from '../widgets/dropdown-menu'
import { Col } from '../layout/col'
import { Row } from '../layout/row'
import generateFilterDropdownItems from '../search/search-dropdown-helpers'
import { InfoTooltip } from '../widgets/info-tooltip'
import { Input } from '../widgets/input'
import { MoneyDisplay } from '../bet/money-display'
import { MOD_ACTION_TEXT_CLASS, ModActionBadge } from '../moderation/mod-action'

function MultiSortDropdown(props: {
  sort: MultiSort
  setSort: (sort: MultiSort) => void
}) {
  const { sort, setSort } = props
  return (
    <DropdownMenu
      closeOnClick
      items={generateFilterDropdownItems(SORTS, setSort)}
      buttonContent={
        <Row className="text-ink-500 items-center gap-0.5">
          <span className="whitespace-nowrap text-sm font-medium">
            {SORTS.find((s) => s.value === sort)?.label}
          </span>
          <ChevronDownIcon className="h-4 w-4" />
        </Row>
      }
      buttonClass={
        'h-8 rounded-full bg-ink-100 hover:bg-ink-200 text-ink-600 dark:bg-ink-300 dark:hover:bg-ink-400 py-1 text-sm px-3'
      }
    />
  )
}

export function SearchCreateAnswerPanel(props: {
  contract: MultiContract
  canAddAnswer: boolean
  // The creator reviews new answers, and this user's would be held for
  // their approval rather than added (common/pending-answer.ts).
  needsApproval?: boolean
  // An answer this user submitted is being held for approval.
  onAnswerHeld?: () => void
  text: string
  setText: (text: string) => void
  setIsSearchOpen?: (isSearchOpen: boolean) => void
  className?: string
  sort: MultiSort
  setSort: (sort: MultiSort) => void
  showDefaultSort?: boolean
  setDefaultSort: () => void
  // Can only set the default sort because the user is a mod or admin
  defaultSortModAction?: boolean
}) {
  const {
    contract,
    text,
    setText,
    setIsSearchOpen,
    className,
    sort,
    setSort,
    showDefaultSort,
    setDefaultSort,
    defaultSortModAction,
    needsApproval,
    onAnswerHeld,
  } = props

  const canAddAnswer = props.canAddAnswer

  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isAddingAnswer, setIsAddingAnswer] = useState(false)
  const [isInputFocused, setIsInputFocused] = useState(false)
  const shouldExpandSearch = isInputFocused || text.length > 0

  // If the live contract is behind the server, keep the locked quote until
  // the next contract update. A retry still requires an explicit click.
  const [quote, setQuote] = useState<{
    contract: MultiContract
    amount: number
  }>()
  const answerCost =
    quote?.contract === contract
      ? quote.amount
      : getAnswerCostFromLiquidity(
          contract.totalLiquidity,
          contract.answers.length
        )

  const submitAnswer = async () => {
    if (!text.trim() || isSubmitting) return
    setIsSubmitting(true)
    try {
      const props = { contractId: contract.id, text: text.trim() }
      if (needsApproval) {
        await api('market/:contractId/suggest-answer', {
          ...props,
          expectedCost: answerCost,
        })
        toast.success('Submitted for approval')
        onAnswerHeld?.()
      } else {
        await api('market/:contractId/answer', props)
        setSort('new')
      }
      setText('')
    } catch (e) {
      if (
        e instanceof APIError &&
        e.code === 409 &&
        e.details &&
        typeof e.details === 'object' &&
        'answerCost' in e.details
      ) {
        const amount = e.details.answerCost
        if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0)
          setQuote({ contract, amount })
      }
      toast.error(e instanceof Error ? e.message : 'Error adding answer')
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleAddAnswerClick = () => {
    if (!text) {
      setIsAddingAnswer(true)
      inputRef.current?.focus()
    } else {
      submitAnswer()
    }
  }

  const isCashContract = contract.token === 'CASH'
  const inputRef = useRef<HTMLInputElement>(null)
  const buttonsRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (inputRef.current && buttonsRef.current) {
      const buttonsWidth = buttonsRef.current.offsetWidth
      inputRef.current.style.paddingRight = `${buttonsWidth + 8}px`
    }
  }, [text, canAddAnswer, needsApproval, answerCost])

  return (
    <Col className={clsx(className)}>
      <Row className={'w-full items-center gap-1 py-1 sm:gap-2'}>
        <div className="relative min-w-0 flex-1">
          <Input
            value={text}
            ref={inputRef}
            onFocus={() => {
              setIsInputFocused(true)
              setIsSearchOpen?.(true)
            }}
            onChange={(e) => {
              setText(e.target.value)
              if (isAddingAnswer) {
                setIsAddingAnswer(false)
              }
            }}
            className="!bg-canvas-50 !h-8 w-full flex-grow !rounded-full !pl-7 !text-sm"
            placeholder={
              isAddingAnswer
                ? 'Enter new answer'
                : canAddAnswer
                ? needsApproval
                  ? 'Search or suggest answer'
                  : 'Search or add answer'
                : 'Search answers'
            }
            onBlur={() => {
              setIsInputFocused(false)
              if (!text) {
                setIsSearchOpen?.(false)
                setIsAddingAnswer(false)
              }
            }}
          />
          <FaSearch className="text-ink-400 dark:text-ink-500 absolute left-2 top-2 h-4 w-4" />
          {(text || canAddAnswer) && (
            <Row
              ref={buttonsRef}
              className="absolute right-1 top-0.5 h-7 items-center gap-1.5"
            >
              {text && (
                <button
                  className={clsx('group h-full')}
                  onMouseDown={(e) => e.preventDefault()}
                  onTouchStart={(e) => e.preventDefault()}
                  onClick={() => setText('')}
                >
                  <XCircleIcon className="fill-ink-500 dark:fill-ink-500 group-hover:fill-ink-600 dark:group-hover:fill-ink-600 h-7 w-7 items-center transition-colors" />
                </button>
              )}

              {canAddAnswer && (
                <Button
                  className="!rounded-full !px-3"
                  size="2xs"
                  color={text ? 'indigo' : 'indigo-outline'}
                  loading={isSubmitting}
                  onClick={withTracking(handleAddAnswerClick, 'submit answer')}
                >
                  {needsApproval && text ? (
                    'Submit for approval'
                  ) : (
                    <>
                      {needsApproval ? 'Suggest' : 'Add'}
                      {text ? (
                        <span className="text-ink-200 dark:text-ink-800 ml-1">
                          <MoneyDisplay
                            amount={answerCost}
                            isCashContract={isCashContract}
                          />
                        </span>
                      ) : (
                        <span className="ml-1">answer</span>
                      )}
                    </>
                  )}
                </Button>
              )}
            </Row>
          )}
        </div>
        <div
          className={clsx(
            'shrink-0',
            shouldExpandSearch ? 'hidden sm:block' : 'block'
          )}
        >
          <MultiSortDropdown sort={sort} setSort={setSort} />
        </div>
      </Row>
      {canAddAnswer && needsApproval && (text || isAddingAnswer) && (
        <div className="text-ink-500 px-2 pb-1 text-xs">
          <MoneyDisplay amount={answerCost} isCashContract={isCashContract} />{' '}
          is held now. You get it back if it's declined or withdrawn, or isn't
          reviewed within 7 days.
        </div>
      )}
      {showDefaultSort && (
        <Row
          className={clsx(
            'flex-grow items-center justify-end gap-0.5 text-xs font-semibold',
            defaultSortModAction ? MOD_ACTION_TEXT_CLASS : 'text-primary-700'
          )}
        >
          {defaultSortModAction && <ModActionBadge />}
          <button className="hover:underline" onClick={setDefaultSort}>
            Set default
          </button>
          <div className="mb-1 flex items-center">
            <InfoTooltip
              size="sm"
              text={`This sets the default sort order to ${
                SORTS.find((s) => s.value === sort)?.label
              } for all users`}
              tooltipParams={{ placement: 'bottom' }}
            />
          </div>
        </Row>
      )}
    </Col>
  )
}
