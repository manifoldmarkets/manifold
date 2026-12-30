import clsx from 'clsx'

import { Answer } from 'common/answer'
import {
  BinaryContract,
  Contract,
  CPMMMultiContract,
  tradingAllowed,
} from 'common/contract'
import { MultiBettor } from 'web/components/answers/answer-components'
import { BetButton } from 'web/components/bet/feed-bet-button'
import { TradeButton } from 'web/components/browse-v2/market-card'
import { useUser } from 'web/hooks/use-user'
import { track } from 'web/lib/service/analytics'

export function BinaryBetButtons(props: {
  contract: BinaryContract
  featured?: boolean
}) {
  const { contract, featured } = props
  const user = useUser()
  const location = featured ? 'home featured' : 'home card'
  const buttons = (
    <BetButton
      contract={contract}
      user={user}
      location={location}
      labels={
        featured ? { yes: 'Bet Yes', no: 'Bet No' } : { yes: 'Yes', no: 'No' }
      }
      className={clsx(
        'grid w-full grid-cols-2 [&>button]:mr-0 [&>button]:rounded-lg [&>button]:font-semibold [&>button]:ring-0',
        featured
          ? [
              'gap-3 [&>button]:h-12 [&>button]:text-base [&>button]:!text-white',
              '[&>button:first-child:hover]:bg-teal-800 dark:[&>button:first-child:hover]:bg-teal-200 [&>button:first-child]:bg-teal-700 dark:[&>button:first-child]:bg-teal-300',
              '[&>button:last-child:hover]:bg-scarlet-800 dark:[&>button:last-child:hover]:bg-scarlet-200 [&>button:last-child]:bg-scarlet-700 dark:[&>button:last-child]:bg-scarlet-300',
            ]
          : [
              'gap-2 [&>button]:h-10 sm:[&>button]:h-9',
              '[&>button:first-child:hover]:bg-teal-600/20 [&>button:first-child]:bg-teal-600/10 [&>button:first-child]:text-teal-800',
              '[&>button:last-child:hover]:bg-scarlet-600/20 [&>button:last-child]:bg-scarlet-600/10 [&>button:last-child]:text-scarlet-800',
            ]
      )}
    />
  )
  if (featured || user) return buttons

  // The grid's original TradeButton also reports intent before sign-in.
  // BetButton reports its own intent only for signed-in users.
  return (
    <div
      onClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest('button'))
          track('bet intent', {
            location,
            token: contract.token,
            contractId: contract.id,
            signedOut: true,
          })
      }}
    >
      {buttons}
    </div>
  )
}

export function GridTradeButton({ contract }: { contract: Contract }) {
  return (
    <div
      className={clsx(
        '[&_button:hover]:bg-primary-600/20 [&_button]:!text-primary-800 [&_button]:h-10 [&_button]:w-full [&_button]:rounded-lg sm:[&_button]:h-9',
        contract.outcomeType === 'MULTIPLE_CHOICE' &&
          "[&_button]:after:content-['_on_an_answer']"
      )}
    >
      <TradeButton contract={contract} location="home card" />
    </div>
  )
}

export function FeaturedAnswerBet(props: {
  contract: CPMMMultiContract
  answer: Answer
}) {
  const { contract, answer } = props
  const user = useUser()
  if (!tradingAllowed(contract, answer)) return null

  // MultiBettor opens a ticket even when signed out. Keep the original
  // button sign-in and pending-market flow until the user is authenticated.
  return (
    <div
      role="group"
      aria-label={`Bet on ${answer.text}`}
      data-home-bet
      className="[&_button:hover]:!bg-primary-700 dark:[&_button:hover]:!bg-primary-300 [&_button]:!bg-primary-600 dark:[&_button]:!bg-primary-400 relative z-20 shrink-0 [&_button]:h-12 [&_button]:rounded-lg [&_button]:px-5 [&_button]:text-base [&_button]:font-semibold [&_button]:!text-white [&_button]:ring-0"
    >
      {user ? (
        <MultiBettor contract={contract} answer={answer} />
      ) : (
        <TradeButton
          contract={contract}
          answerId={answer.id}
          location="home featured"
        />
      )}
    </div>
  )
}
