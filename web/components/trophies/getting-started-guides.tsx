import {
  Disclosure,
  DisclosureButton,
  DisclosurePanel,
} from '@headlessui/react'
import { CheckCircleIcon, ChevronDownIcon } from '@heroicons/react/solid'
import { useEffect, useRef, useState } from 'react'
import { GiOpenChest, GiTwoCoins } from 'react-icons/gi'

import { LEARN_STEPS, LEARN_STEPS_ENABLED, LearnStep } from 'common/learn-steps'
import { isStarterTrophy, TROPHY_DEFINITIONS } from 'common/trophies'
import { DAY_MS } from 'common/util/time'
import { QuestsModal } from 'web/components/home/quests-or-streak'
import { Modal } from 'web/components/layout/modal'
import { useRecordLearnStep } from 'web/hooks/use-record-learn-step'
import { usePrivateUser, useUser } from 'web/hooks/use-user'
import { TrophyCtaButton } from './trophy-cta-button'
import { TrophyHowTo } from './trophy-how-to'

const actions: Record<LearnStep, { title: string; text: string }> = {
  quests: {
    title: 'Open your quests',
    text: 'Find daily and weekly ways to earn mana under Streak on Home.',
  },
  'loan-chest': {
    title: 'How the loan chest works',
    text: 'See when the chest appears and what the gold coins mean.',
  },
}

export function GettingStartedGuides() {
  const user = useUser()
  const account = usePrivateUser()
  const [panel, setPanel] = useState<LearnStep>()
  const recordChest = useRecordLearnStep('loan-chest')
  const section = useRef<HTMLElement>(null)
  useEffect(() => {
    // The tab loads after the router tries to scroll to the fragment.
    if (window.location.hash === '#getting-started')
      section.current?.scrollIntoView({ block: 'start' })
  }, [account?.id])
  if (!LEARN_STEPS_ENABLED || !user || !account || account.id !== user.id)
    return null
  const done = LEARN_STEPS.filter((step) => account.learnSteps?.includes(step))
  return (
    <section
      ref={section}
      id="getting-started"
      className="border-ink-200 scroll-mt-16 rounded-xl border px-4 py-3"
    >
      <h2 className="flex items-center justify-between gap-2 font-semibold">
        Getting Started guides
        <span className="text-ink-600 shrink-0 text-sm font-normal">
          {done.length}/{LEARN_STEPS.length} explored
        </span>
      </h2>
      <div className="divide-ink-100 mt-1 divide-y">
        {LEARN_STEPS.map((step) => (
          <div key={step} className="py-3">
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => {
                setPanel(step)
                if (step === 'loan-chest') recordChest()
              }}
              className="text-primary-600 flex min-h-[44px] items-center gap-2 font-medium hover:underline"
            >
              {done.includes(step) && (
                <CheckCircleIcon
                  className="h-5 w-5 text-teal-600"
                  aria-label="Completed"
                />
              )}
              {actions[step].title}
            </button>
            <p className="text-ink-700 mt-1 text-sm">{actions[step].text}</p>
          </div>
        ))}
        <Disclosure as="div">
          <DisclosureButton className="text-ink-800 group flex min-h-[44px] w-full items-center justify-between pt-2 font-semibold">
            Browse all how-tos
            <ChevronDownIcon className="h-5 w-5 group-data-[open]:rotate-180" />
          </DisclosureButton>
          <DisclosurePanel className="divide-ink-100 mt-2 divide-y">
            {TROPHY_DEFINITIONS.filter(isStarterTrophy).map((def) => (
              <Disclosure as="div" key={def.id}>
                <DisclosureButton className="text-ink-800 group flex w-full items-center justify-between py-2 text-left">
                  {def.label}
                  <ChevronDownIcon className="h-4 w-4 group-data-[open]:rotate-180" />
                </DisclosureButton>
                <DisclosurePanel className="text-ink-700 space-y-2 pb-3 text-sm">
                  <p>{def.howTo ?? def.description}</p>
                  {def.about && <p>{def.about}</p>}
                  <TrophyHowTo
                    trophyId={def.id}
                    source="getting started guides"
                  />
                  <TrophyCtaButton
                    definition={def}
                    source="getting started guides"
                    className="min-h-[44px] w-full"
                  />
                </DisclosurePanel>
              </Disclosure>
            ))}
          </DisclosurePanel>
        </Disclosure>
      </div>
      {panel === 'quests' && (
        <QuestsModal open user={user} setOpen={() => setPanel(undefined)} />
      )}
      {panel === 'loan-chest' && (
        <Modal
          open
          setOpen={() => setPanel(undefined)}
          size="sm"
          ariaLabel="Daily loan chest"
        >
          <div className="bg-canvas-0 text-ink-1000 space-y-4 rounded-xl p-5">
            <h2 className="text-lg font-semibold">Daily loan chest</h2>
            <p className="text-ink-700 flex gap-3 text-sm">
              <GiOpenChest
                aria-hidden
                className="h-7 w-7 shrink-0 text-amber-700"
              />
              {user.createdTime > Date.now() - 2 * DAY_MS
                ? 'The chest appears next to your net worth on Home once your account is two days old.'
                : 'Look for the chest next to your net worth on Home.'}
            </p>
            <p className="text-ink-700 flex gap-3 text-sm">
              <GiTwoCoins
                aria-hidden
                className="h-7 w-7 shrink-0 text-amber-500"
              />
              Eligible investments can earn you an interest-free mana loan.
              Tapping the gold coins on Home claims it immediately.
            </p>
            <p className="text-ink-600 text-sm">
              This preview doesn’t take out a loan.
            </p>
            <button
              type="button"
              className="bg-primary-500 min-h-[44px] w-full rounded-lg font-medium text-white"
              onClick={() => setPanel(undefined)}
            >
              Got it
            </button>
          </div>
        </Modal>
      )}
    </section>
  )
}
