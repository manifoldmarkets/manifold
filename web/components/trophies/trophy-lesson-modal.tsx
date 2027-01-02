import dynamic from 'next/dynamic'
import { GiOpenChest, GiTwoCoins } from 'react-icons/gi'

import type { TrophyDefinition } from 'common/trophies'
import { Button } from 'web/components/buttons/button'
import { Modal } from 'web/components/layout/modal'
import { useRecordLearnStep } from 'web/hooks/use-record-learn-step'
import { useUser } from 'web/hooks/use-user'

const QuestsModal = dynamic(() =>
  import('web/components/home/quests-or-streak').then((m) => m.QuestsModal)
)

export function TrophyLessonModal(props: {
  definition: TrophyDefinition
  setOpen: (open: boolean) => void
}) {
  const { definition, setOpen } = props
  const user = useUser()
  const recordChest = useRecordLearnStep('loan-chest')
  if (!user) return null
  if (definition.statKey === 'questsOpened')
    return <QuestsModal open user={user} setOpen={setOpen} fromTrophies />

  return (
    <Modal
      open
      setOpen={setOpen}
      size="sm"
      ariaLabel="Loan Chest"
      closeButtonPosition="inside"
      className="bg-canvas-0 text-ink-900 space-y-4 rounded-t-2xl p-5 sm:rounded-2xl"
    >
      <h2 className="text-xl font-bold">Loan Chest</h2>
      <p>
        {definition.howTo} Your investments can qualify you for a daily
        interest-free mana loan.
      </p>
      <div className="bg-canvas-50 space-y-4 rounded-xl p-4 text-sm">
        <p className="flex items-center gap-3">
          <GiOpenChest
            aria-hidden
            className="h-9 w-9 shrink-0 text-amber-700"
          />
          <span>
            <b>Brown chest</b>
            <br />
            There’s no loan ready to claim right now.
          </span>
        </p>
        <p className="flex items-center gap-3">
          <GiTwoCoins aria-hidden className="h-9 w-9 shrink-0 text-amber-500" />
          <span>
            <b>Gold coins</b>
            <br />
            Tapping the coins on Home takes out the loan immediately.
          </span>
        </p>
      </div>
      <p className="text-ink-600 text-sm">
        This lesson won’t borrow mana. You can claim the trophy without taking a
        loan.
      </p>
      <Button
        className="min-h-[44px] w-full"
        onClick={() => {
          recordChest()
          setOpen(false)
        }}
      >
        Got it
      </Button>
    </Modal>
  )
}
