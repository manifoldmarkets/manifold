import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { getMembershipGrantView } from 'common/membership-grants'
import {
  EMPTY_STARTER_STATS,
  getTrophyDefinition,
  getTrophyPrizeStanding,
  TrophyPrizeAccount,
} from 'common/trophies'

// The app shell imports the site logo through Next's asset loader.
const svgLoader = require.extensions['.svg']
require.extensions['.svg'] = () => undefined
const { TrophyCard } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./trophy-card') as typeof import('./trophy-card')
const { TrophyOnboardingSection } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./trophy-onboarding-section') as typeof import('./trophy-onboarding-section')
if (svgLoader) require.extensions['.svg'] = svgLoader
else delete require.extensions['.svg']

const loaded: TrophyPrizeAccount = {
  standing: getTrophyPrizeStanding('free'),
  isStarterAccount: true,
  noPrize: [],
  grants: getMembershipGrantView({ paid: null, free: null }, [], Date.now()),
}

for (const [state, prizeAccount, message] of [
  [
    'loading',
    { ...loaded, grants: undefined, grantsLoading: true },
    /Loading membership reward/,
  ],
  ['failed', { ...loaded, grantsError: true }, /Membership reward unavailable/],
  ['ready', loaded, /Plus/],
] as const) {
  test(`Claim and Collect wait only for membership rewards (${state})`, () => {
    const definition = getTrophyDefinition('starter-days')!
    const card = (value: number, collect = false) =>
      renderToStaticMarkup(
        <TrophyCard
          definition={definition}
          isOwnProfile
          progress={{
            trophyId: definition.id,
            currentValue: value,
            highestMilestone: null,
            nextMilestone: null,
          }}
          claimedIds={new Set(collect ? ['five-days'] : [])}
          rewarded={
            value === 3
              ? [{ trophyId: definition.id, milestoneId: 'back-again' }]
              : []
          }
          prizeAccount={prizeAccount}
          onClaim={() => undefined}
        />
      )
    const check = (html: string, membership: boolean) => {
      const action = html.match(
        /<button[^>]*?(?:aria-label="(?:Collect\.|Claim )[^"]*"[^>]*>|>Claim )/
      )?.[0]
      assert.ok(action, html.replace(/<[^>]*>/g, ''))
      assert.equal(
        action.includes(' disabled=""'),
        membership && state !== 'ready'
      )
      assert.equal(
        html.includes('>Try again</button>'),
        membership && state === 'failed'
      )
      if (membership) assert.match(html, message)
    }
    check(card(5), true)
    check(card(3), true)
    check(card(5, true), true)
    check(card(2), false)
    const starter = renderToStaticMarkup(
      <TrophyOnboardingSection
        userId="owner"
        starter={{ ...EMPTY_STARTER_STATS, starterDays: 5 }}
        claims={[]}
        rewarded={[]}
        prizeAccount={prizeAccount}
        claimingId={null}
        onClaim={() => undefined}
      />
    )
    const starterRow = (name: string) => {
      const row = starter
        .split('</li>')
        .find((line) => line.includes(`aria-label="Claim ${name}"`))
      assert.ok(row, name)
      return row
    }
    check(starterRow('Five Days'), true)
    check(starterRow('Back Again'), false)
  })
}
