import Link from 'next/link'
import { useEffect, useState } from 'react'

import { formatAiOdds } from 'common/ai-hub'
import { getDisplayProbability } from 'common/calculate'
import { CommodityMarket } from 'common/commodities'
import {
  BinaryContract,
  Contract,
  contractPath,
  CPMMMultiContract,
  CPMMNumericContract,
  isMultiCpmm,
} from 'common/contract'
import { BetDialog, MultiBetDialog } from 'web/components/bet/bet-dialog'
import { isClosed } from 'web/components/contract/contracts-table'
import { MODAL_CLASS, Modal } from 'web/components/layout/modal'
import { useLiveContract } from 'web/hooks/use-contract'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import { onSignedOutBetPress } from 'web/lib/util/signed-out-bet'

const location = 'commodities'

export function CommodityDialog(props: {
  market: CommodityMarket
  asOf?: string
  close: () => void
}) {
  const { market, close, asOf } = props
  const [contract, setContract] = useState<Contract | null>()
  useEffect(() => {
    let current = true
    api('get-contract', { contractId: market.id })
      .then((c) => current && setContract(c))
      .catch(() => current && setContract(null))
    return () => {
      current = false
    }
  }, [market.id])
  if (contract)
    return <MarketDetail initial={contract} asOf={asOf} close={close} />
  return (
    <Modal
      open
      setOpen={close}
      className={MODAL_CLASS}
      ariaLabel={market.question}
    >
      <p role="status">
        {contract === null
          ? 'This market couldn’t load. Try again in a moment.'
          : 'Loading the market…'}
      </p>
    </Modal>
  )
}

function MarketDetail(props: {
  initial: Contract
  asOf?: string
  close: () => void
}) {
  const { initial, asOf, close } = props
  const contract = useLiveContract(initial)
  const [bet, setBet] = useState(false)
  const user = useUser()
  const { question, id, uniqueBettorCount } = contract
  const shut =
    contract.isResolved ||
    isClosed(contract) ||
    contract.deleted ||
    contract.visibility !== 'public'
  const binary =
    contract.outcomeType === 'BINARY' ? (contract as BinaryContract) : undefined
  const prob = binary ? getDisplayProbability(binary) : undefined
  const ticket = { open: true, setOpen: close, trackingLocation: location }
  if (bet && !shut) {
    if (binary) return <BetDialog contract={binary} {...ticket} />
    if (isMultiCpmm(contract))
      return (
        <MultiBetDialog
          contract={contract as CPMMMultiContract | CPMMNumericContract}
          {...ticket}
        />
      )
  }
  const startBet = () => {
    track('bet intent', { contractId: id, location })
    if (!user) {
      onSignedOutBetPress({ contractId: id, location, surface: 'button' })
      return
    }
    setBet(true)
  }
  return (
    <Modal open setOpen={close} className={MODAL_CLASS} ariaLabel={question}>
      <div className="flex w-full flex-col gap-4">
        <h2 className="text-xl font-bold leading-snug">{question}</h2>
        <p className="text-ink-600 text-sm">
          @{contract.creatorUsername} · {uniqueBettorCount}{' '}
          {uniqueBettorCount === 1 ? 'trader' : 'traders'}
        </p>
        {asOf && <p className="text-ink-700">{asOf}</p>}
        {shut ? (
          <p>This market is no longer open.</p>
        ) : (
          <>
            {prob !== undefined && Number.isFinite(prob) && (
              <p>
                Current odds{' '}
                <strong className="text-primary-700 ml-2 text-xl">
                  {formatAiOdds(prob)}
                </strong>
              </p>
            )}
            <button
              type="button"
              className="bg-primary-600 hover:bg-primary-700 rounded-lg px-4 py-3 font-bold text-white"
              onClick={startBet}
            >
              {binary ? 'Bet' : 'Choose an outcome'}
            </button>
          </>
        )}
        <Link
          href={contractPath(contract)}
          className="text-primary-700 text-center font-semibold hover:underline"
          onClick={() =>
            track('click commodities market', {
              contractId: id,
              section: 'details',
            })
          }
        >
          Open market and rules
        </Link>
      </div>
    </Modal>
  )
}
