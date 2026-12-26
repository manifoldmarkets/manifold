'use client'
import clsx from 'clsx'
import { WebPriceInDollars, PaymentAmount } from 'common/economy'
import { ENV_CONFIG } from 'common/envs/constants'

import { Txn } from 'common/txn'
import { DAY_MS } from 'common/util/time'
import { sum } from 'lodash'
import Image from 'next/image'
import { useEffect, useState } from 'react'
import { Row } from 'web/components/layout/row'
import { usePrivateUser, useUser } from 'web/hooks/use-user'
import { APIError, api } from 'web/lib/api/api'
import { Button } from './buttons/button'
import { Modal } from './layout/modal'
import { AmountInput } from './widgets/amount-input'
import { Col } from './layout/col'
import { shortenNumber } from 'common/util/formatNumber'
import { TokenNumber } from './widgets/token-number'
import { FundsSelector } from 'web/components/gidx/funds-selector'
import { firebaseLogin, User } from 'web/lib/firebase/users'
import {
  checkoutURL,
  getPaymentReturnUrl,
  markCardPaymentStarted,
} from 'web/lib/service/stripe'
import { getSaleCardPriceInDollars } from 'common/holiday-sale'
import { useActiveHolidaySale } from 'web/hooks/use-holiday-sale'

const formatDollars = (dollars: number) =>
  Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2)

const BUY_MANA_GRAPHICS = [
  '/buy-mana-graphics/10k.png',
  '/buy-mana-graphics/25k.png',
  '/buy-mana-graphics/100k.png',
  '/buy-mana-graphics/1M.png',
]

export function AddFundsModal(props: {
  open: boolean
  setOpen(open: boolean): void
}) {
  const { open, setOpen } = props
  // TODO: check if they're registered already in gidx & get their status
  // const res = useAPIGetter('get-monitor-status-gidx', {})

  return (
    <Modal
      ariaLabel="Buy mana"
      open={open}
      setOpen={setOpen}
      size="lg"
      className="bg-canvas-0 text-ink-1000 rounded-md p-8"
    >
      <BuyManaTab />
      {/* <Tabs
        trackingName="buy modal tabs"
        className="[&_svg]:hidden" // hide carousel switcher
        tabs={buildArray(
          {
            title: 'Buy mana',
            content: <BuyManaTab onClose={() => setOpen(false)} />,
          },
          {
            title: 'Earn free mana',
            content: (
              <>
                <div className="my-4">Other ways to earn mana:</div>
                <OtherWaysToGetMana />
              </>
            ),
          }
        )}
      /> */}
    </Modal>
  )
}

export function BuyManaTab() {
  const user = useUser()
  const privateUser = usePrivateUser()
  const [loadingPrice, setLoadingPrice] = useLoadingPrice()

  return (
    <Col className={'gap-2'}>
      <FundsSelector
        onSelectPriceInDollars={(dollarAmount) => {
          if (!user || !privateUser) return firebaseLogin()
          setLoadingPrice(dollarAmount)
        }}
        loadingPrice={loadingPrice}
      />
    </Col>
  )
}

// The price that was pressed, while Stripe's page loads.
export const useLoadingPrice = () => {
  const [loadingPrice, setLoadingPrice] = useState<WebPriceInDollars | null>(
    null
  )

  // Going back from Stripe can bring this page back just as it was left, with
  // every price still disabled.
  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) setLoadingPrice(null)
    }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [])

  return [loadingPrice, setLoadingPrice] as const
}

export function PriceTile(props: {
  amounts: PaymentAmount
  index: number
  loadingPrice: WebPriceInDollars | null
  disabled: boolean
  user: User | null | undefined
  onClick: () => void
}) {
  const { loadingPrice, onClick, amounts, index, user } = props
  const { mana, priceInDollars, bonusInDollars } = amounts

  // Holiday sale: the API puts the coupon on the card checkout, so show the
  // price Stripe will charge.
  const holidaySale = useActiveHolidaySale()
  const discounted = holidaySale
    ? getSaleCardPriceInDollars(priceInDollars, holidaySale.manaDiscount)
    : priceInDollars
  const salePrice = discounted < priceInDollars ? discounted : undefined

  const isCurrentlyLoading = loadingPrice === priceInDollars
  const disabled = props.disabled || (loadingPrice && !isCurrentlyLoading)

  const onClickHandler = (e: React.MouseEvent) => {
    if (!user) {
      e.preventDefault()
      firebaseLogin()
      return
    }
    markCardPaymentStarted()
    onClick()
  }

  const imgSrc =
    BUY_MANA_GRAPHICS[Math.min(index, BUY_MANA_GRAPHICS.length - 1)]
  const tile = (
    <button
      className={clsx(
        ' bg-canvas-0 group relative flex h-fit w-full flex-col items-center rounded text-center shadow transition-all ',
        disabled
          ? 'pointer-events-none cursor-not-allowed opacity-50'
          : 'opacity-90 ring-2 ring-opacity-0 hover:opacity-100 hover:ring-opacity-100',
        'ring-indigo-600',
        isCurrentlyLoading && 'pointer-events-none animate-pulse cursor-wait'
      )}
      type={'submit'}
      onClick={onClickHandler}
    >
      <Col className={' w-full items-center rounded-t px-4 pb-2 pt-4'}>
        <Image
          src={imgSrc}
          alt={`${shortenNumber(mana)} mana`}
          className="100%"
          width={120}
          height={120}
        />

        <div
          className={clsx(
            'text-ink-1000 text-lg font-semibold',
            imgSrc == '/buy-mana-graphics/10k.png' ||
              imgSrc == '/buy-mana-graphics/25k.png'
              ? '-mt-6'
              : '-mt-3'
          )}
        >
          Ṁ{shortenNumber(mana)}{' '}
        </div>
        {bonusInDollars > 0 && (
          <Row
            className={clsx(
              `mx-auto items-center justify-center gap-1 whitespace-nowrap text-sm text-amber-600 dark:text-amber-400 `
            )}
          >
            <span>+</span>
            <TokenNumber
              coinType="sweepies"
              className="text-lg font-bold"
              amount={bonusInDollars}
              numberType="short"
            />{' '}
            <span>free</span>
          </Row>
        )}
      </Col>

      <div
        className={clsx(
          'w-full rounded-b px-4 py-1 text-lg font-semibold text-white sm:text-xl',
          'bg-indigo-600'
        )}
      >
        {salePrice !== undefined ? (
          <>
            <span className="mr-1.5 text-sm font-normal text-white/70 line-through sm:text-base">
              ${priceInDollars}
            </span>
            Buy ${formatDollars(salePrice)}
          </>
        ) : (
          <>Buy ${priceInDollars}</>
        )}
      </div>
    </button>
  )
  const [url, setUrl] = useState('https://manifold.markets/checkout')
  useEffect(() => setUrl(getPaymentReturnUrl()), [])
  return (
    <form
      action={checkoutURL(user?.id || '', amounts.priceInDollars, url)}
      method="POST"
    >
      {tile}
    </form>
  )
}

export const SpiceToManaForm = (props: {
  onBack: () => void
  onClose: () => void
}) => {
  const [amount, setAmount] = useState<number | undefined>(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const onSubmit = async () => {
    if (!amount) return
    setLoading(true)
    try {
      await api('convert-sp-to-mana', { amount })
      setLoading(false)
      setAmount(amount)
      setError(null)
      props.onClose()
    } catch (e) {
      console.error(e)
      setError(e instanceof APIError ? e.message : 'Error converting')
      setLoading(false)
    }
  }

  return (
    <>
      <div className="my-4">Convert at a rate of 1 prize point to 1 mana.</div>
      <div className="text-ink-500 mb-2 text-sm">Amount</div>
      <AmountInput amount={amount} onChangeAmount={setAmount} />
      <div className="mt-4 flex gap-2">
        <Button color="gray" onClick={props.onBack}>
          Back
        </Button>
        <Button
          color="gradient"
          disabled={!amount}
          loading={loading}
          onClick={onSubmit}
        >
          Convert to {ENV_CONFIG.moneyMoniker}
          {amount}
        </Button>
      </div>
      <Row className="text-error mt-2 text-sm">{error}</Row>
    </>
  )
}

export const use24hrUsdPurchasesInDollars = (userId: string) => {
  const [purchases, setPurchases] = useState<Txn[]>([])

  useEffect(() => {
    api('txns', {
      category: 'MANA_PURCHASE',
      toId: userId,
      after: Date.now() - DAY_MS,
    }).then(setPurchases)
  }, [userId])

  return sum(purchases.map((t) => t.data?.paidInCents)) / 100
}
