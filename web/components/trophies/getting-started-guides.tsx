import {
  Disclosure,
  DisclosureButton,
  DisclosurePanel,
} from '@headlessui/react'
import { CheckCircleIcon, ChevronDownIcon } from '@heroicons/react/solid'
import Link from 'next/link'

import { LEARN_STEPS, LEARN_STEPS_ENABLED, LearnStep } from 'common/onboarding'
import { isStarterTrophy, TROPHY_DEFINITIONS } from 'common/trophies'
import { usePrivateUser } from 'web/hooks/use-user'
import { TrophyHowTo } from './trophy-how-to'

const actions: Record<LearnStep, { title: string; text: string }> = {
  quests: {
    title: 'Open your quests',
    text: 'Tap your streak on Home to see daily and weekly ways to earn mana.',
  },
  'loan-chest': {
    title: 'Open the loan chest',
    text: 'After two days, eligible investments unlock the Loan chest on Home. A gold chest claims your daily loan when you tap it.',
  },
}

export function GettingStartedGuides() {
  const account = usePrivateUser()
  if (!LEARN_STEPS_ENABLED || !account) return null
  const done = LEARN_STEPS.filter((step) => account.learnSteps?.includes(step))
  return (
    <section className="border-ink-200 rounded-xl border px-4 py-3">
      <h2 className="flex items-center justify-between gap-2 font-semibold">
        Getting Started
        <span className="text-ink-600 text-sm font-normal">
          {done.length}/{LEARN_STEPS.length} explored
        </span>
      </h2>
      <div className="divide-ink-100 mt-1 divide-y">
        {LEARN_STEPS.map((step) => (
          <div key={step} className="py-3">
            <Link
              href={'/home#' + step}
              className="text-primary-600 flex items-center gap-2 font-medium hover:underline"
            >
              {done.includes(step) && (
                <CheckCircleIcon
                  className="h-5 w-5 text-teal-600"
                  aria-label="Completed"
                />
              )}
              {actions[step].title}
            </Link>
            <p className="text-ink-700 mt-1 text-sm">{actions[step].text}</p>
          </div>
        ))}
        <Disclosure as="div">
          <DisclosureButton className="text-ink-800 group flex w-full items-center justify-between pt-3 font-semibold">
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
                  <TrophyHowTo trophyId={def.id} />
                  {def.link && (
                    <Link
                      className="text-primary-600 inline-block font-medium hover:underline"
                      href={def.link.href}
                    >
                      {def.link.text}
                    </Link>
                  )}
                </DisclosurePanel>
              </Disclosure>
            ))}
          </DisclosurePanel>
        </Disclosure>
      </div>
    </section>
  )
}
