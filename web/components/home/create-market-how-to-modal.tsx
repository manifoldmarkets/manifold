import clsx from 'clsx'
import Link from 'next/link'
import { useEffect } from 'react'

import { buttonClass } from 'web/components/buttons/button'
import { Modal } from 'web/components/layout/modal'
import { HowToGuide } from 'web/components/trophies/trophy-how-to'
import { CREATE_MARKET_HOW_TO } from 'web/components/trophies/trophy-how-tos'
import { track } from 'web/lib/service/analytics'

// The picture guide to making a market, from the How? button on the weekly
// create-a-market quest.
export function CreateMarketHowToModal(props: {
  open: boolean
  setOpen: (open: boolean) => void
}) {
  const { open, setOpen } = props

  useEffect(() => {
    if (open) track('quest how-to opened', { questType: 'MARKETS_CREATED' })
  }, [open])

  return (
    <Modal
      open={open}
      setOpen={setOpen}
      size="sm"
      closeButtonPosition="inside"
      ariaLabel={CREATE_MARKET_HOW_TO.title}
      className="bg-canvas-0 text-ink-900 rounded-t-2xl px-5 py-6 sm:rounded-2xl"
    >
      <div className="flex flex-col gap-4 [text-wrap:pretty]">
        <HowToGuide howTo={CREATE_MARKET_HOW_TO} />
        <Link
          href="/create"
          className={clsx(buttonClass('md', 'indigo'), 'w-full')}
          onClick={() => setOpen(false)}
        >
          Create a market
        </Link>
      </div>
    </Modal>
  )
}
