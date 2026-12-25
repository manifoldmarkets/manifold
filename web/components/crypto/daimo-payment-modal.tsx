import {
  DaimoModal,
  DaimoSDKProvider,
  type DaimoModalProps,
} from '@daimo/sdk/web'
import '@daimo/sdk/web/theme.css'

const centerModalStyles = `
  /* Override Daimo's desktop bottom-sheet positioning to center the modal */
  @media (min-width: 640px) {
    .daimo-modal-backdrop + .daimo-fixed.daimo-inset-x-0.daimo-bottom-0.daimo-z-50.daimo-flex.daimo-justify-center.daimo-pointer-events-none {
      inset: 0 !important;
      align-items: center !important;
    }
  }
  /* @tailwindcss/forms adds padding to input[type="text"] which collapses
     Daimo's dynamic-width amount input (width: Nch) to 0px content area */
  input.daimo-bg-transparent {
    padding: 0;
  }
`

// This file brings in a lot of wallet code. Load it with import() once there is
// a payment session, never with a normal import from a page.
export function DaimoPaymentModal(props: DaimoModalProps) {
  return (
    <DaimoSDKProvider>
      <style dangerouslySetInnerHTML={{ __html: centerModalStyles }} />
      <DaimoModal {...props} />
    </DaimoSDKProvider>
  )
}
