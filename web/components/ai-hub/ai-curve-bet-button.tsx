import clsx from 'clsx'
import { capitalize } from 'lodash'
import Link from 'next/link'
import { ReactNode, useState } from 'react'

import { AiCurveGroup } from 'common/ai-hub'
import {
  CPMMMultiContract,
  CPMMNumericContract,
  MultiContract,
  contractPath,
} from 'common/contract'
import { TRADE_TERM } from 'common/envs/constants'
import { answerToRange } from 'common/number'
import { NumericBetPanel } from 'web/components/answers/numeric-bet-panel'
import { MultiBetDialog } from 'web/components/bet/bet-dialog'
import { isClosed } from 'web/components/contract/contracts-table'
import { Col } from 'web/components/layout/col'
import { MODAL_CLASS, Modal } from 'web/components/layout/modal'
import { useLiveContract } from 'web/hooks/use-contract'
import { useUser } from 'web/hooks/use-user'
import { track } from 'web/lib/service/analytics'
import { onSignedOutBetPress } from 'web/lib/util/signed-out-bet'

const LOCATION = 'ai hub'

// The Bet button on a row of the page. `dialog` is the ticket it opens for
// someone signed in; a signed-out press goes to sign-in like every other bet
// button.
function AiBetButton(props: {
  contract: MultiContract
  // What is being bet on, for a screen reader.
  ariaLabel: string
  // The row's name, for tracking.
  line: string
  dialog: (setOpen: (open: boolean) => void) => ReactNode
}) {
  const { contract, ariaLabel, line, dialog } = props
  const user = useUser()
  const [open, setOpen] = useState(false)
  if (isClosed(contract) || contract.isResolved) return null

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        onClick={() => {
          track('bet intent', {
            location: LOCATION,
            token: contract.token,
            contractId: contract.id,
            signedOut: !user,
            line,
          })
          if (!user) {
            onSignedOutBetPress({
              contractId: contract.id,
              location: LOCATION,
              surface: 'button',
            })
            return
          }
          setOpen(true)
        }}
        className="bg-primary-600/10 text-primary-700 hover:bg-primary-600 shrink-0 rounded-md px-3 py-1 text-sm font-semibold transition-colors hover:text-white"
      >
        {capitalize(TRADE_TERM)}
      </button>
      {open && dialog(setOpen)}
    </>
  )
}

// Bets on one line of the chart: on the market's answers that price it. A
// number market's ticket opens with those answers picked. Any other market
// opens its usual ticket, where the answers are picked by hand.
export function AiCurveBetButton(props: {
  contract: MultiContract
  group: AiCurveGroup
  // "O(n!)"
  line: string
  // When the line gets to human-level AI, to end a sentence: "before 2029".
  years: string
}) {
  const { contract, group, line, years } = props
  return (
    <AiBetButton
      contract={contract}
      ariaLabel={`${capitalize(
        TRADE_TERM
      )} on ${line}: human-level AI ${years}`}
      line={line}
      dialog={(setOpen) =>
        contract.outcomeType === 'NUMBER' ? (
          <RangeBetDialog
            contract={contract as CPMMNumericContract}
            group={group}
            line={line}
            years={years}
            setOpen={setOpen}
          />
        ) : (
          <MultiBetDialog
            contract={contract as CPMMMultiContract}
            open
            setOpen={setOpen}
            trackingLocation={LOCATION}
          />
        )
      }
    />
  )
}

// Bets on the market behind a row: its own ticket, whatever kind of market
// it is.
export function AiMarketBetButton(props: {
  contract: MultiContract
  // The row's name: "Encryption breaks".
  line: string
}) {
  const { contract, line } = props
  return (
    <AiBetButton
      contract={contract}
      ariaLabel={`${capitalize(TRADE_TERM)} on ${line}: ${contract.question}`}
      line={line}
      dialog={(setOpen) => (
        <LiveBetDialog contract={contract} setOpen={setOpen} />
      )}
    />
  )
}

// The page's copy of a market can be a few minutes old. The ticket follows
// the market itself.
function LiveBetDialog(props: {
  contract: MultiContract
  setOpen: (open: boolean) => void
}) {
  const contract = useLiveContract(props.contract)
  return (
    <MultiBetDialog
      contract={contract as CPMMMultiContract | CPMMNumericContract}
      open
      setOpen={props.setOpen}
      trackingLocation={LOCATION}
    />
  )
}

// The ends of a range on a market whose answers are years: 2029 to 2031 is
// the years 2029 and 2030.
const yearRange = (low: number, high: number) =>
  !Number.isInteger(low) || !Number.isInteger(high)
    ? `${low} to ${high}`
    : high - low <= 1
    ? `${low}`
    : `${low} to ${high - 1}`

function RangeBetDialog(props: {
  contract: CPMMNumericContract
  group: AiCurveGroup
  line: string
  years: string
  setOpen: (open: boolean) => void
}) {
  const { contract, group, line, years, setOpen } = props
  const ids = new Set(group.answerIds)
  const ranges = contract.answers
    .filter((a) => ids.has(a.id))
    .map(answerToRange)
  const initialRange: [number, number] | undefined =
    ranges.length > 0
      ? [
          Math.min(...ranges.map((r) => r[0])),
          Math.max(...ranges.map((r) => r[1])),
        ]
      : undefined

  return (
    <Modal
      open
      setOpen={setOpen}
      ariaLabel={`${capitalize(TRADE_TERM)} on ${contract.question}`}
      size="lg"
      className={clsx(
        MODAL_CLASS,
        'pointer-events-auto max-h-[32rem] overflow-auto'
      )}
    >
      <Col className="w-full gap-2">
        <Link
          href={contractPath(contract)}
          className="text-primary-700 text-xl hover:underline"
        >
          {contract.question}
        </Link>
        {initialRange && (
          <p className="text-ink-600 text-sm">
            {line}: human-level AI {years}. Those years are picked below. Drag
            the ends to change them.
          </p>
        )}
        <NumericBetPanel
          contract={contract}
          initialRange={initialRange}
          formatRange={yearRange}
        />
      </Col>
    </Modal>
  )
}
