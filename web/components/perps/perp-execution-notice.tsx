import {
  PerpOrder,
  PERP_NEXT_PRICE_NOTICE,
  PERP_PENDING_CLOSE_NOTICE,
} from 'common/perps/orders'
import { formatMoneyPrecise } from 'common/util/format'
import { Row } from 'web/components/layout/row'

const formatOrderTime = (ts: number) =>
  new Date(ts).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })

export function PerpExecutionNotice({
  order,
  closing = false,
  onDismiss,
}: {
  order?: PerpOrder | null
  closing?: boolean
  // Puts away an order that did not fill.
  onDismiss?: () => void
}) {
  const pending = order?.status === 'pending'
  const failed = order?.status === 'expired' || order?.status === 'rejected'
  return (
    <div
      className="text-ink-600 bg-canvas-50 border-ink-200 rounded-lg border px-3 py-2 text-xs leading-relaxed"
      role="status"
      aria-live="polite"
    >
      <Row className="items-baseline justify-between gap-3">
        <p className="text-ink-700 font-medium">
          {pending
            ? 'Waiting for the next price'
            : failed
            ? 'Order did not fill'
            : 'Fills at the next price'}
        </p>
        {failed && onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            className="text-ink-600 hover:text-ink-900 -my-1 shrink-0 py-1 font-medium underline"
          >
            Dismiss
          </button>
        )}
      </Row>
      <p className="mt-1">
        {pending
          ? 'Order submitted. It executes automatically even if you leave this page; if it cannot fill, you will be notified and any reserve is returned. Orders cannot be cancelled.'
          : failed
          ? order.error ??
            'Your order could not execute. Reserved mana was returned.'
          : PERP_NEXT_PRICE_NOTICE}
      </p>
      {failed && (
        <p className="mt-1">
          Placed {formatOrderTime(order.createdTime)}. Any reserved mana has
          been returned.
        </p>
      )}
      {pending && order.reservedMana > 0 && (
        <p className="mt-1">
          {formatMoneyPrecise(order.reservedMana)} reserved until execution.
        </p>
      )}
      {pending && (
        <p className="mt-1">Expires {formatOrderTime(order.expiresTime)}.</p>
      )}
      {closing && !failed && (
        <p className="mt-1">{PERP_PENDING_CLOSE_NOTICE}</p>
      )}
      {!failed && (
        <p className="mt-1">
          Updates may take longer on slow feeds. If the order expires, reserved
          mana is returned.
        </p>
      )}
    </div>
  )
}
