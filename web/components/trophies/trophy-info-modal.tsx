import clsx from 'clsx'
import Link from 'next/link'

import { TrophyDefinition, TrophyMilestone } from 'common/trophies'
import { Modal } from 'web/components/layout/modal'
import { TrophyBadgeImage } from './trophy-badge-image'
import { TrophyHowTo } from './trophy-how-to'
import { getTrophyHowTo } from './trophy-how-tos'
import { TROPHY_TIER_STYLES } from './trophy-styles'

// What a trophy is for. Opens from any trophy card, for anyone.
export function TrophyInfoModal(props: {
  definition: TrophyDefinition
  milestone: TrophyMilestone
  open: boolean
  setOpen: (open: boolean) => void
  // Scroll to the picture how-to on open.
  focusHowTo?: boolean
}) {
  const { definition, milestone, open, setOpen, focusHowTo } = props
  const style = TROPHY_TIER_STYLES[milestone.tier]
  return (
    <Modal
      open={open}
      setOpen={setOpen}
      size="sm"
      closeButtonPosition="inside"
      ariaLabel={milestone.name}
      className="bg-canvas-0 text-ink-900 rounded-t-2xl px-5 py-6 sm:rounded-2xl"
    >
      <div className="flex flex-col items-center gap-3 text-center [text-wrap:pretty]">
        <div
          className={clsx(
            'rounded-full bg-gradient-to-br',
            style.gradient,
            style.ringWidth
          )}
        >
          <div className="bg-canvas-50 flex h-20 w-20 items-center justify-center rounded-full">
            <TrophyBadgeImage
              trophyId={definition.id}
              milestone={milestone}
              className="h-16 w-16"
              emojiClassName="text-4xl"
            />
          </div>
        </div>
        <h2 className="text-xl font-bold">{milestone.name}</h2>
        <p>{definition.description}.</p>
        {getTrophyHowTo(definition.id) ? (
          <TrophyHowTo trophyId={definition.id} focus={focusHowTo} />
        ) : (
          definition.howTo && (
            <p className="text-ink-700 text-sm">{definition.howTo}</p>
          )
        )}
        {definition.about && (
          <p className="text-ink-600 text-sm">{definition.about}</p>
        )}
        {definition.link && (
          <Link
            href={definition.link.href}
            className="text-primary-600 text-sm font-medium hover:underline"
          >
            {definition.link.text}
          </Link>
        )}
      </div>
    </Modal>
  )
}
