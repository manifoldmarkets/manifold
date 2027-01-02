import {
  CheckoutEventType,
  UnifoldProvider,
  useUnifold,
} from '@unifold/connect-react'
import '@unifold/connect-react/styles.css'
import { useEvent } from 'client-common/hooks/use-event'
import { useEffect, useRef } from 'react'
import { useTheme } from 'web/hooks/use-theme'

export type UnifoldWindowProps = {
  clientSecret: string
  // The buyer picked a way to pay, so from here on they may have sent money.
  onMethodPicked: () => void
  // Unifold saw a payment. Only our API decides whether it counts.
  onPaid: () => void
  onClose: () => void
}

// Unifold's payment window. It is about 3 MB, so load this file with import(),
// and only once the buyer has chosen crypto.
export default function UnifoldWindow(props: UnifoldWindowProps) {
  const { theme } = useTheme()
  return (
    <UnifoldProvider
      publishableKey={process.env.NEXT_PUBLIC_UNIFOLD_KEY ?? ''}
      config={{
        appearance: theme,
        enableTransferCrypto: true,
        enableConnectWallet: true,
        // We take cards through Stripe only.
        enableFiatOnramp: false,
        enableCashApp: false,
        enableApplePay: false,
        enableGooglePay: false,
      }}
    >
      <OpenCheckout {...props} />
    </UnifoldProvider>
  )
}

function OpenCheckout(props: UnifoldWindowProps) {
  const { beginCheckout } = useUnifold()
  const onMethodPicked = useEvent(props.onMethodPicked)
  const onPaid = useEvent(props.onPaid)
  const onClose = useEvent(props.onClose)

  const opened = useRef(false)
  useEffect(() => {
    if (opened.current) return
    opened.current = true
    beginCheckout({
      clientSecret: props.clientSecret,
      onSuccess: () => onPaid(),
      onClose: () => onClose(),
      onEvent: (event) => {
        if (event.type === CheckoutEventType.METHOD_SELECTED) onMethodPicked()
      },
    }).catch(() => {
      // Closing the window rejects with CHECKOUT_CANCELLED, which onClose
      // already covers. The window shows the buyer any real error itself.
    })
  }, [])

  return null
}
