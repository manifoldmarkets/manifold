import {
  XIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from '@heroicons/react/solid'
import clsx from 'clsx'
import Link from 'next/link'
import { ReactNode, useEffect, useState } from 'react'

import { getDisplayProbability } from 'common/calculate'
import { sideOdds, CommoditySeries } from 'common/commodities'
import {
  BinaryContract,
  Contract,
  contractPath,
  CPMMMultiContract,
  CPMMNumericContract,
  isMultiCpmm,
} from 'common/contract'
import { MultiBetDialog } from 'web/components/bet/bet-dialog'
import { BuyPanel } from 'web/components/bet/bet-panel'
import { isClosed } from 'web/components/contract/contracts-table'
import { MODAL_CLASS, Modal } from 'web/components/layout/modal'
import { useLiveContract } from 'web/hooks/use-contract'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import { MarketActions, SaveMarket, Selection, Traders } from './market-row'

type Props = {
  series: CommoditySeries[]
  selection: Selection
  actions: MarketActions
  mobile: boolean
  close: () => void
}

export function CommodityTicket(props: Props) {
  const { market } = props.selection
  const [contract, setContract] = useState<Contract | null>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let current = true
    api('get-contract', { contractId: market.id })
      .then((c) => {
        if (current) setContract(c?.id === market.id ? c : null)
      })
      .catch(() => current && setContract(null))
    return () => {
      current = false
    }
  }, [market.id, attempt])

  return contract ? (
    <LiveTicket {...props} initial={contract} />
  ) : (
    <Shell {...props}>
      <p className="font-semibold">{market.question}</p>
      <p className="mt-3 text-sm" role="status">
        {contract === null ? (
          <>
            Couldn’t load this market.{' '}
            <button
              className="text-primary-700 font-bold"
              onClick={() => {
                setContract(undefined)
                retry(attempt + 1)
              }}
            >
              Try again
            </button>
          </>
        ) : (
          'Loading the market…'
        )}
      </p>
    </Shell>
  )
}

function Shell(props: Props & { children: ReactNode }) {
  const { selection, actions, mobile, close, children } = props
  const content = (
    <div className="w-full min-w-0">
      <div className="mb-2 flex items-center justify-between gap-1">
        <h2 className="text-ink-600 flex-1 text-sm font-bold">Trade</h2>
        <SaveMarket market={selection.market} actions={actions} />
        <button
          aria-label="Close ticket"
          onClick={close}
          className="hover:bg-canvas-100 rounded p-1.5"
        >
          <XIcon className="text-ink-600 h-5 w-5" />
        </button>
      </div>
      {children}
    </div>
  )
  return mobile ? (
    <Modal
      open
      setOpen={close}
      position="bottom"
      adaptToKeyboard
      hideCloseButton
      ariaLabel={selection.market.question}
      className={MODAL_CLASS + ' !py-3'}
    >
      {content}
    </Modal>
  ) : (
    <section
      aria-label="Trade"
      className="border-ink-200 bg-canvas-0 max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-xl border px-4 pb-4 pt-2"
    >
      {content}
    </section>
  )
}

function LiveTicket(props: Props & { initial: Contract }) {
  const {
    selection: { market, side, asOf },
    mobile,
    close,
    actions,
  } = props
  const contract = useLiveContract(props.initial)
  const { id, question, uniqueBettorCount, closeTime } = contract
  if (
    contract.deleted ||
    contract.visibility !== 'public' ||
    contract.token !== 'MANA' ||
    contract.isResolved ||
    isClosed(contract) ||
    id !== market.id
  )
    return (
      <Shell {...props}>
        <p role="status">This market is no longer available to trade.</p>
      </Shell>
    )
  if (isMultiCpmm(contract))
    return (
      <MultiBetDialog
        contract={contract as CPMMMultiContract | CPMMNumericContract}
        open
        setOpen={close}
        trackingLocation="commodities"
      />
    )
  const binary =
    contract.outcomeType === 'BINARY' && contract.mechanism === 'cpmm-1'
      ? (contract as BinaryContract)
      : undefined
  const prob = binary ? getDisplayProbability(binary) : undefined
  const current =
    prob !== undefined && Number.isFinite(prob) && prob >= 0 && prob <= 1
      ? prob
      : undefined
  const previous =
    market.prob !== undefined ? sideOdds(market.prob, 'YES') : undefined
  // Adjacent contracts must have the same threshold. Never carry over the
  // amount or limit order when switching contracts.
  const grid = props.series.find((s) => s.cells.some((c) => c.market.id === id))
  const cell = grid?.cells.find((c) => c.market.id === id)
  const dates = grid?.cells.filter((c) => c.level === cell?.level) ?? []
  const index = dates.findIndex((c) => c.market.id === id)
  return (
    <Shell {...props}>
      <h3 className="font-semibold leading-snug">{question}</h3>
      <div className="text-ink-600 mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <Traders n={uniqueBettorCount} />
        <span>@{contract.creatorUsername}</span>
        <Link
          href={contractPath(contract)}
          onClick={() =>
            track('click commodities market', {
              contractId: id,
              section: 'details',
            })
          }
          className="text-primary-700 font-semibold hover:underline"
        >
          Market &amp; rules ↗
        </Link>
      </div>
      {closeTime && (
        <p className="text-ink-600 mt-1 text-xs">
          Closes{' '}
          {new Date(closeTime).toLocaleString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            timeZoneName: 'short',
          })}
        </p>
      )}
      {binary && current !== undefined ? (
        <>
          <div className="bg-canvas-50 my-3 rounded-lg px-3 py-2 text-sm">
            <div className="flex items-center justify-between gap-1 font-bold tabular-nums">
              <span className="text-ink-600 text-xs font-medium">
                Current odds
              </span>
              <span className="text-teal-700">
                YES {sideOdds(current, 'YES')}
              </span>
              <span className="text-scarlet-700">
                NO {sideOdds(current, 'NO')}
              </span>
            </div>
            {asOf ? (
              <div className="text-ink-700 mt-1 text-xs">Snapshot · {asOf}</div>
            ) : (
              previous &&
              previous !== sideOdds(current, 'YES') && (
                <div className="text-ink-700 mt-1 text-xs">
                  Board showed YES {previous}
                </div>
              )
            )}
          </div>
          <BuyPanel
            contract={binary}
            initialOutcome={side}
            inModal={mobile}
            compact
            alwaysShowOutcomeSwitcher
            location="commodities"
            className="!m-0 !p-0"
          >
            {(chosen) =>
              !asOf &&
              cell &&
              dates.length > 1 &&
              cell.market.question === question && (
                <div className="mb-2 flex items-center justify-between gap-1 text-xs font-semibold">
                  {[-1, 1].map((step) => {
                    const next = dates[index + step]
                    const Icon = step < 0 ? ChevronLeftIcon : ChevronRightIcon
                    return (
                      <button
                        type="button"
                        key={step}
                        disabled={!next}
                        onClick={() =>
                          actions.open(next.market, 'dates', chosen ?? side)
                        }
                        className={clsx(
                          'text-primary-700 hover:bg-primary-50 flex items-center gap-1 rounded-md py-2 disabled:invisible',
                          step > 0 && 'flex-row-reverse'
                        )}
                      >
                        <Icon className="h-4 w-4" />
                        {next?.date}
                      </button>
                    )
                  })}
                </div>
              )
            }
          </BuyPanel>
        </>
      ) : (
        <p role="status">Trading is unavailable.</p>
      )}
    </Shell>
  )
}
