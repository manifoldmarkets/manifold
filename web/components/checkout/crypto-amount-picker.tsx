import { SparklesIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import {
  CRYPTO_PURCHASE_AMOUNTS,
  getCryptoPurchaseMana,
} from 'common/crypto-checkout'
import { formatMoney } from 'common/util/format'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'

export function CryptoAmountPicker(props: {
  amount: number
  setAmount: (amount: number) => void
  isFirstCryptoPurchase: boolean
  disabled: boolean
}) {
  const { amount, setAmount, isFirstCryptoPurchase, disabled } = props
  const { manaAmount, bonusAmount } = getCryptoPurchaseMana(
    amount,
    isFirstCryptoPurchase
  )

  return (
    <Col className="gap-3">
      <div
        role="radiogroup"
        aria-label="Amount"
        className="grid grid-cols-3 gap-2"
      >
        {CRYPTO_PURCHASE_AMOUNTS.map((dollars) => {
          const isSelected = dollars === amount
          return (
            <button
              key={dollars}
              type="button"
              role="radio"
              aria-checked={isSelected}
              disabled={disabled}
              onClick={() => setAmount(dollars)}
              className={clsx(
                'rounded-lg border-2 px-2 py-2.5 text-base font-semibold transition-colors',
                'disabled:cursor-not-allowed disabled:opacity-50',
                isSelected
                  ? 'border-primary-500 bg-primary-50 text-primary-700'
                  : 'border-ink-200 bg-canvas-0 text-ink-700 hover:border-primary-300'
              )}
            >
              ${dollars.toLocaleString('en-US')}
            </button>
          )
        })}
      </div>

      <Col className="bg-canvas-50 gap-0.5 rounded-lg px-4 py-3 text-center">
        <span className="text-ink-900 text-lg font-semibold">
          You get {formatMoney(manaAmount)}
        </span>
        {bonusAmount > 0 && (
          <Row className="items-center justify-center gap-1 text-sm font-medium text-amber-700 dark:text-amber-400">
            <SparklesIcon className="h-4 w-4" />
            Includes a {formatMoney(bonusAmount)} bonus
          </Row>
        )}
      </Col>
    </Col>
  )
}
