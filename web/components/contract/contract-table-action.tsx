import {
  Contract,
  BinaryContract,
  CPMMMultiContract,
  isMultiCpmm,
} from 'common/contract'
import { User } from 'common/user'
import { useState } from 'react'
import { firebaseLogin } from 'web/lib/firebase/users'
import { previewTourOrder } from '../onboarding/tips-replay'
import { BetDialog, MultiBetDialog } from '../bet/bet-dialog'
import { Button } from '../buttons/button'
import { MODAL_CLASS, Modal } from '../layout/modal'
import { Row } from '../layout/row'
import { NumericResolutionPanel } from '../numeric-resolution-panel'
import { ResolutionPanel } from '../resolution-panel'
import { isClosed } from './contracts-table'
import {
  AnswersResolvePanel,
  IndependentAnswersResolvePanel,
} from '../answers/answer-resolve-panel'
import { useUser } from 'web/hooks/use-user'
import { track } from 'web/lib/service/analytics'
import { onSignedOutBetPress } from 'web/lib/util/signed-out-bet'
import { PollPanel } from '../poll/poll-panel'
import { TRADE_TERM } from 'common/envs/constants'
import { capitalize } from 'lodash'
import { BinaryOutcomes } from '../bet/bet-panel'

export function Action(props: { contract: Contract }) {
  const { contract } = props
  return (
    <Row className="h-min flex-wrap gap-2 align-top">
      <VoteButton contract={contract} />
      <BetButton contract={contract} />
      <ResolveButton contract={contract} />
    </Row>
  )
}

const VoteButton = (props: { contract: Contract }) => {
  const user = useUser()
  const [open, setOpen] = useState(false)

  if (props.contract.outcomeType === 'POLL') {
    return (
      <>
        <Button
          size="2xs"
          color="gray-outline"
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            if (!user) {
              firebaseLogin()
              return
            }
            setOpen(true)
          }}
        >
          Vote
        </Button>
        {open && (
          <Modal
            open={open}
            setOpen={setOpen}
            size="md"
            className={MODAL_CLASS}
          >
            <PollPanel contract={props.contract} />
          </Modal>
        )}
      </>
    )
  }

  return <></>
}

export function BetButton(props: {
  contract: Contract
  user?: User | null
  initialOutcome?: BinaryOutcomes
  questionTitle?: string
}) {
  const { contract, initialOutcome, questionTitle } = props
  const user = useUser()
  const [open, setOpen] = useState(false)
  const [openMC, setOpenMC] = useState(false)
  if (
    !isClosed(contract) &&
    !contract.isResolved &&
    (contract.mechanism === 'cpmm-1' || isMultiCpmm(contract))
  ) {
    return (
      <>
        <Button
          size="2xs"
          color={'indigo-outline'}
          aria-label={`${capitalize(TRADE_TERM)} on ${
            questionTitle ?? contract.question
          }`}
          aria-haspopup="dialog"
          data-welcome-tip={
            contract.outcomeType === 'BINARY' && contract.token === 'MANA'
              ? 'discover'
              : undefined
          }
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            track('bet intent', {
              location: 'contract table',
              token: contract.token,
              contractId: contract.id,
              outcome: initialOutcome,
              signedOut: !user,
            })
            if (!user && !(user === null && previewTourOrder(contract))) {
              onSignedOutBetPress({
                contractId: contract.id,
                location: 'contract table',
                surface: 'button',
                outcome: initialOutcome,
              })
              return
            }
            if (contract.mechanism === 'cpmm-1') {
              setOpen(true)
            } else {
              setOpenMC(true)
            }
          }}
        >
          {capitalize(TRADE_TERM)}
        </Button>
        {openMC && (
          <MultiBetDialog
            contract={contract as CPMMMultiContract}
            open={openMC}
            setOpen={setOpenMC}
          />
        )}
        {open && (
          <BetDialog
            contract={contract as BinaryContract}
            open={open}
            setOpen={setOpen}
            trackingLocation="contract table"
            initialOutcome={initialOutcome}
            questionPseudonym={questionTitle}
          />
        )}
      </>
    )
  }
  return <></>
}

export function ResolveButton(props: { contract: Contract }) {
  const { contract } = props
  const user = useUser()
  const [open, setOpen] = useState(false)
  const isClosed = contract.closeTime && contract.closeTime < Date.now()
  if (
    user &&
    isClosed &&
    !contract.isResolved &&
    contract.creatorId === user?.id &&
    (contract.outcomeType === 'PSEUDO_NUMERIC' ||
      contract.outcomeType === 'BINARY' ||
      contract.outcomeType === 'QUADRATIC_FUNDING' ||
      contract.outcomeType === 'MULTIPLE_CHOICE')
  ) {
    return (
      <>
        <Button
          size="2xs"
          color={isClosed ? 'red' : 'gray-outline'}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setOpen(true)
          }}
        >
          Resolve
        </Button>
        {open && (
          <Modal
            open={open}
            setOpen={setOpen}
            className={MODAL_CLASS}
            size="md"
          >
            <SmallResolutionPanel contract={contract} setOpen={setOpen} />
          </Modal>
        )}
      </>
    )
  }
  return <></>
}

export function SmallResolutionPanel(props: {
  contract: Contract
  setOpen: (open: boolean) => void
}) {
  const { contract, setOpen } = props
  const outcomeType = contract.outcomeType
  return outcomeType === 'PSEUDO_NUMERIC' ? (
    <NumericResolutionPanel
      contract={contract}
      onClose={() => setOpen(false)}
      inModal
    />
  ) : outcomeType === 'BINARY' ? (
    <ResolutionPanel
      contract={contract}
      onClose={() => setOpen(false)}
      inModal
    />
  ) : outcomeType === 'MULTIPLE_CHOICE' && !contract.shouldAnswersSumToOne ? (
    <IndependentAnswersResolvePanel
      contract={contract as CPMMMultiContract}
      onClose={() => setOpen(false)}
      show={true}
    />
  ) : outcomeType === 'MULTIPLE_CHOICE' ? (
    <AnswersResolvePanel
      contract={contract as CPMMMultiContract}
      onClose={() => setOpen(false)}
      inModal
    />
  ) : (
    <></>
  )
}
