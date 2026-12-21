import clsx from 'clsx'
import dynamic from 'next/dynamic'
import { useState } from 'react'

import { PerpContract } from 'common/contract'
import { Button } from 'web/components/buttons/button'
import {
  Modal,
  MODAL_CLASS,
  SCROLLABLE_MODAL_CLASS,
} from 'web/components/layout/modal'

// Perpetuals have a separate trade panel, outside the yes/no bet flow.
export function PerpTrade({ contract }: { contract: PerpContract }) {
  const [open, setOpen] = useState(false)
  if (contract.isResolved) return null
  return (
    <>
      <Button
        size="xs"
        color="indigo-outline"
        aria-label={`Trade on ${contract.question}`}
        aria-haspopup="dialog"
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          setOpen(true)
        }}
      >
        Trade
      </Button>
      {open && (
        <Modal
          open
          setOpen={setOpen}
          ariaLabel={contract.question}
          className={clsx(MODAL_CLASS, SCROLLABLE_MODAL_CLASS)}
        >
          <h2 className="text-ink-1000 mb-3 text-lg font-semibold">
            {contract.question}
          </h2>
          <PerpOverview contract={contract} tradeOnly />
        </Modal>
      )}
    </>
  )
}

const PerpOverview = dynamic(
  () =>
    import('web/components/perps/perp-overview').then((m) => m.PerpOverview),
  { ssr: false }
)
