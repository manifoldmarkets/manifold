import Link from 'next/link'
import { Page } from 'web/components/layout/page'
import { Col } from 'web/components/layout/col'
import { SEO } from 'web/components/SEO'
import { ChevronLeftIcon, StarIcon } from '@heroicons/react/outline'
import { GuidelinesSearch } from 'web/components/guidelines-search'
import { SectionNav } from 'web/components/guidelines-sections'

export default function CommunityGuidelinesTrophiesPage() {
  return (
    <Page
      trackPageView="community guidelines trophies page"
      className="!col-span-7"
    >
      <SEO
        title="Community Guidelines — Trophies"
        description="What's not allowed when earning Manifold trophies, and what happens if you game them."
      />
      <Col className="mx-auto w-full max-w-5xl px-4 py-8">
        <Link
          href="/community-guidelines"
          className="text-ink-500 hover:text-primary-500 mb-3 inline-flex items-center gap-1 text-sm"
        >
          <ChevronLeftIcon className="h-4 w-4" /> Community Guidelines
        </Link>
        <div className="text-primary-500 flex items-center gap-2">
          <StarIcon className="h-6 w-6" />
          <h1 className="text-4xl font-bold">Trophies</h1>
        </div>

        <p className="text-ink-600 mt-3 text-lg">
          Trophies reward what you actually do on Manifold: trading, making
          markets, writing comments people like and bringing friends. Earn them
          by using the site, not by gaming them.
        </p>

        <GuidelinesSearch />

        <div className="border-ink-200 bg-canvas-0 mt-6 rounded-xl border-2 p-6">
          <h2 id="not-allowed" className="text-ink-1000 text-xl font-semibold">
            What's not allowed
          </h2>
          <p className="text-ink-700 mt-3">
            Earn trophies by doing what they're for. Don't fake them, pay other
            people for them, or use alts or bots to earn them for you. For
            example:
          </p>
          <ul className="text-ink-700 mt-3 list-disc space-y-2 pl-5">
            <li>
              Farming comment likes: posting spam or bait comments to collect
              likes, paying mana for likes, or trading likes with other people.
            </li>
            <li>
              Lending or borrowing mana for Net Worth: sending someone mana so
              they can claim Net Worth tiers, then getting it back.
            </li>
            <li>
              Using alts or bots to place trades, make markets, sign up as your
              referrals or like your comments (see{' '}
              <Link
                href="/community-guidelines/accounts"
                className="text-primary-500 underline"
              >
                Accounts
              </Link>
              ).
            </li>
            <li>
              Any other trick to reach a trophy without doing what it's for.
            </li>
          </ul>
          <p className="text-ink-700 mt-3">
            If you find a way to claim a trophy you shouldn't be able to, report
            it to{' '}
            <a
              href="mailto:info@manifold.markets"
              className="text-primary-500 underline"
            >
              info@manifold.markets
            </a>{' '}
            instead of using it.
          </p>
        </div>

        <div className="border-ink-200 bg-canvas-0 mt-6 rounded-xl border-2 p-6">
          <h2 id="consequences" className="text-ink-1000 text-xl font-semibold">
            What happens if you do
          </h2>
          <p className="text-ink-700 mt-3">
            We have low tolerance for trophy abuse. If we suspect it, we may:
          </p>
          <ul className="text-ink-700 mt-3 list-disc space-y-2 pl-5">
            <li>fine you more than the trophies were worth</li>
            <li>
              block your account from trophy rewards and reduce or stop your
              other bonuses
            </li>
            <li>remove you from trophy rankings</li>
          </ul>
        </div>

        <SectionNav currentHref="/community-guidelines/trophies" />
      </Col>
    </Page>
  )
}
