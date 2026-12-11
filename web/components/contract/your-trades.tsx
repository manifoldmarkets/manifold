import { useBetsOnce, useUnfilledBets } from 'client-common/hooks/use-bets'
import { Bet, LimitBet } from 'common/bet'
import { Contract } from 'common/contract'
import { ContractMetric } from 'common/contract-metric'
import { sortBy } from 'lodash'
import { unionCopies } from 'common/live-reads'
import { ContractBetsTable } from 'web/components/bet/contract-bets-table'
import { LoanButton } from 'web/components/bet/loan-button'
import { YourOrders } from 'web/components/bet/order-book'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'

export function YourTrades(props: {
  contract: Contract
  contractMetric: ContractMetric | undefined
  yourNewBets: Bet[]
}) {
  const { contract, contractMetric, yourNewBets } = props
  const user = useUser()

  const staticBets = useBetsOnce((params) => api('bets', params), {
    contractId: contract.id,
    userId: !user ? 'loading' : user.id,
    order: 'asc',
  })

  // A bet in both is its copies combined: a read after the user's trade can
  // hold an older copy than the one loaded here (e.g. before a fill).
  const userBets = sortBy(
    unionCopies(yourNewBets, staticBets ?? []),
    'createdTime'
  )
  const visibleUserBets = userBets.filter(
    (bet) => !bet.isRedemption && bet.amount !== 0
  )

  const allLimitBets =
    contract.mechanism === 'cpmm-1'
      ? // eslint-disable-next-line react-hooks/rules-of-hooks
        useUnfilledBets(
          contract.id,
          (params) => api('bets', params),
          useIsPageVisible,
          { enabled: true }
        ) ?? []
      : []
  const userLimitBets = allLimitBets.filter(
    (bet) => bet.userId === user?.id
  ) as LimitBet[]

  // Show loan button for MANA markets that are not resolved
  const showLoanButton =
    user && contract.token === 'MANA' && !contract.isResolved

  if (
    (userLimitBets.length === 0 || contract.mechanism != 'cpmm-1') &&
    visibleUserBets.length === 0
  ) {
    return null
  }

  return (
    <Col className="my-4 gap-4">
      {contract.mechanism === 'cpmm-1' && (
        <YourOrders contract={contract} bets={userLimitBets} />
      )}

      {visibleUserBets.length > 0 && contractMetric && (
        <Col className="bg-canvas-0 overflow-hidden">
          <Row className="items-center justify-between px-4 pb-1 pt-3">
            <span className="text-ink-900 text-base font-semibold">
              Your trades
            </span>
            {showLoanButton && (
              <LoanButton contractId={contract.id} user={user} />
            )}
          </Row>
          <div className="overflow-x-auto px-4 pb-2">
            <ContractBetsTable
              contractMetric={contractMetric}
              contract={contract}
              bets={userBets}
              isYourBets
            />
          </div>
        </Col>
      )}
    </Col>
  )
}
