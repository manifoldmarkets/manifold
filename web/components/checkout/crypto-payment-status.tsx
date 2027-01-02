import {
  CheckCircleIcon,
  ExclamationCircleIcon,
  QuestionMarkCircleIcon,
} from '@heroicons/react/solid'
import {
  CRYPTO_UNDERPAYMENT_TOLERANCE_PCT,
  type CryptoOrder,
  USDC_UNITS_PER_DOLLAR,
} from 'common/crypto-checkout'
import { formatMoney } from 'common/util/format'
import Link from 'next/link'
import { type ReactNode } from 'react'
import { Button, buttonClass } from 'web/components/buttons/button'
import { Col } from 'web/components/layout/col'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { type CryptoPayment } from 'web/hooks/use-crypto-checkout'

const SUPPORT_EMAIL = 'info@manifold.markets'

// How much is left to pay, or 0 when nothing has arrived yet or the order is
// as good as fully paid.
export const getMissingDollars = (order: CryptoOrder) => {
  // In whole units, as the server counts: $35 less $34.65 is not exactly $0.35.
  const price = Math.round(order.amountDollars * USDC_UNITS_PER_DOLLAR)
  const received = Math.round(order.receivedDollars * USDC_UNITS_PER_DOLLAR)
  const missing = price - received
  const isShort =
    received > 0 && missing * 100 > price * CRYPTO_UNDERPAYMENT_TOLERANCE_PCT
  // Rounded up, so that sending this amount is always enough.
  return isShort ? Math.ceil(missing / (USDC_UNITS_PER_DOLLAR / 100)) / 100 : 0
}

const formatDollars = (dollars: number) =>
  dollars.toLocaleString('en-US', { style: 'currency', currency: 'USD' })

// Where a crypto payment stands, once the payment window is closed.
export function CryptoPaymentStatus(props: {
  payment: CryptoPayment
  onSent: () => void
  onReopen: () => void
  onCancel: () => void
  onDone: () => void
}) {
  const { payment, onSent, onReopen, onCancel, onDone } = props
  const { orderId, order, error, isAsking, isReceived, isMoreComing } = payment

  if (order?.status === 'credited') {
    return (
      <Status
        icon={<CheckCircleIcon className="h-10 w-10 text-teal-600" />}
        title={
          order.manaAmount
            ? `You got ${formatMoney(order.manaAmount)}`
            : 'Your mana has been added'
        }
      >
        <Link href="/" className={buttonClass('lg', 'indigo')}>
          Start predicting
        </Link>
        <Button color="gray-white" onClick={onDone}>
          Buy more
        </Button>
      </Status>
    )
  }

  if (order?.status === 'needs_review') {
    return (
      <Status
        icon={<ExclamationCircleIcon className="h-10 w-10 text-amber-500" />}
        title="We're checking your payment"
        text="We couldn't add your mana automatically. Our team will look at it."
      >
        <SupportNote orderId={orderId} />
      </Status>
    )
  }

  if (order?.status === 'canceled' || order?.status === 'failed') {
    return (
      <Status
        icon={<ExclamationCircleIcon className="text-ink-400 h-10 w-10" />}
        title="This payment was canceled"
        text="If you already sent money, email us and we'll sort it out."
      >
        <SupportNote orderId={orderId} />
        <Button onClick={onDone}>Start again</Button>
      </Status>
    )
  }

  if (isAsking) {
    return (
      <Status
        icon={<QuestionMarkCircleIcon className="text-primary-500 h-10 w-10" />}
        title="Did you send your payment?"
        text={error ?? "If you did, we'll add your mana when it arrives."}
      >
        <Button onClick={onSent}>Yes, I sent it</Button>
        <Button color="gray-outline" onClick={onReopen}>
          Back to payment
        </Button>
        <Button color="gray-white" onClick={onCancel}>
          No, cancel it
        </Button>
      </Status>
    )
  }

  const missing = order && !isMoreComing ? getMissingDollars(order) : 0
  if (order && missing > 0) {
    return (
      <Status
        icon={<ExclamationCircleIcon className="h-10 w-10 text-amber-500" />}
        title={`${formatDollars(missing)} left to pay`}
        text={`We got ${formatDollars(
          order.receivedDollars
        )} of ${formatDollars(
          order.amountDollars
        )}. Send the rest to get your mana.`}
      >
        <Button onClick={onReopen}>Pay the rest</Button>
        <SupportNote orderId={orderId} />
      </Status>
    )
  }

  if (isReceived && !isMoreComing) {
    return (
      <Status
        icon={<LoadingIndicator />}
        title="Payment received, adding your mana"
        text="This can take a few minutes. You can leave this page."
      />
    )
  }

  return (
    <Status
      icon={<LoadingIndicator />}
      title="Waiting for your payment"
      text="We'll add your mana when it arrives. This can take a few minutes, and you can leave this page."
    >
      <Button color="gray-outline" onClick={onReopen}>
        Back to payment
      </Button>
    </Status>
  )
}

function Status(props: {
  icon: ReactNode
  title: string
  text?: string
  children?: ReactNode
}) {
  const { icon, title, text, children } = props
  return (
    <Col
      role="status"
      className="bg-canvas-50 items-center gap-3 rounded-lg p-6 text-center"
    >
      {icon}
      <h2 className="text-ink-900 text-lg font-semibold">{title}</h2>
      {text && <p className="text-ink-600 text-sm">{text}</p>}
      {children && (
        <Col className="mt-1 w-full max-w-xs items-stretch gap-2">
          {children}
        </Col>
      )}
    </Col>
  )
}

function SupportNote(props: { orderId: string }) {
  return (
    <p className="text-ink-500 break-words text-xs">
      Questions? Email{' '}
      <a
        className="text-primary-600 hover:underline"
        href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(
          `Crypto payment ${props.orderId}`
        )}`}
      >
        {SUPPORT_EMAIL}
      </a>{' '}
      and include order {props.orderId}.
    </p>
  )
}
