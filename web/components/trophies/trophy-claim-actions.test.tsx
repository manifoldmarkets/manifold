import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getMembershipGrantView } from 'common/membership-grants'
import {
  EMPTY_CLAIM_PRIZE,
  EMPTY_STARTER_STATS,
  ONBOARDING_MILESTONES,
  computeTrophyProgress,
  getClaimableMilestones,
  getClaimedMilestoneIds,
  getTrophyDefinition,
  getTrophyDefinitionsFor,
  getTrophyDisplayStats,
  getTrophyPrizeStanding,
  TrophyClaim,
  TrophyPrizeAccount,
} from 'common/trophies'
import { formatMoney } from 'common/util/format'
import * as userAchievements from 'web/hooks/use-user-achievements'
import * as userTrophies from 'web/hooks/use-user-trophies'
import { claimTrophies, getTrophyClaimTargets } from './claim-trophies'
import type { TrophyDialog } from './trophy-claim-modal'

// The app shell imports the site logo through Next's asset loader.
const svgLoader = require.extensions['.svg']
require.extensions['.svg'] = () => undefined
const { TrophyCard } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./trophy-card') as typeof import('./trophy-card')
const { ShowcaseBadge, getTrophyShowcaseBadge } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./profile-showcase') as typeof import('./profile-showcase')
const { TrophyOnboardingSection } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./trophy-onboarding-section') as typeof import('./trophy-onboarding-section')
const { TrophiesTab } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./trophies-tab') as typeof import('./trophies-tab')
const { NativeContext } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('web/components/native-message-provider') as typeof import('web/components/native-message-provider')
const { TrophyClaimModal } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./trophy-claim-modal') as typeof import('./trophy-claim-modal')
if (svgLoader) require.extensions['.svg'] = svgLoader
else delete require.extensions['.svg']

const loaded: TrophyPrizeAccount = {
  standing: getTrophyPrizeStanding('free'),
  isStarterAccount: true,
  noPrize: [],
  grants: getMembershipGrantView({ paid: null, free: null }, [], Date.now()),
}

const cut = { ...loaded, standing: getTrophyPrizeStanding('restricted') }

function renderCard(
  trophyId: string,
  props: Partial<ComponentProps<typeof TrophyCard>> = {}
) {
  return renderToStaticMarkup(
    <TrophyCard
      definition={getTrophyDefinition(trophyId)!}
      isOwnProfile
      progress={{
        trophyId,
        currentValue: 0,
        highestMilestone: null,
        nextMilestone: null,
      }}
      claimedIds={new Set()}
      rewarded={[]}
      prizeAccount={cut}
      onClaim={() => undefined}
      {...props}
    />
  )
}

function assertPaused(html: string) {
  assert.match(
    html,
    /<button type="button" class="[^"]*text-ink-500[^"]*">No reward on this account</
  )
  assert.match(html, /Trophy rewards are paused on your account\.</)
  assert.doesNotMatch(html, /Reward:|Loading membership reward|Try again/)
}

test('lessons offer an action, then a claim with no prize or progress counter', () => {
  for (const [id, action] of [
    ['starter-quests', 'Open quests'],
    ['starter-loan-chest', 'View lesson'],
  ]) {
    const card = renderCard(id, { prizeAccount: loaded })
    assert.ok(card.includes(action))
    assert.doesNotMatch(card, /Next milestone|Previous milestone/)
    assert.doesNotMatch(
      card,
      /Reward:|0\/1 lesson|Getting Started guides|Browse all how-tos/
    )
    const def = getTrophyDefinition(id)!
    const ready = renderCard(id, {
      prizeAccount: loaded,
      progress: computeTrophyProgress(def, { [def.statKey]: 1 }),
    })
    assert.ok(ready.includes('Claim ' + def.milestones[0].name))
    const pin = getTrophyShowcaseBadge(def, def.milestones[0], 1)
    assert.equal(pin.stat, '')
    assert.equal(pin.detail, def.label)
    const visitor = renderCard(id, {
      isOwnProfile: false,
      claimedIds: new Set([def.milestones[0].id]),
    })
    assert.match(visitor, /Help:/)
    assert.doesNotMatch(
      visitor,
      /Claim Open|Claim Loan|View lesson|Open quests|Reward:/
    )
    assert.equal(renderCard(id, { isOwnProfile: false }), '')
    assert.doesNotMatch(ready, /Reward:|1\/1 lesson|No reward on this account/)
  }
})

const member = getTrophyDefinition('starter-membership')!
const memberClaim = {
  trophyId: member.id,
  milestoneId: 'member',
  claimedTime: 1,
}

for (const [months, label] of [
  [1, '1 month'],
  [4, '4 months'],
] as const) {
  test(`Member shows ${label} on the owner and visitor cards and pins`, () => {
    for (const isOwnProfile of [true, false]) {
      const stats = getTrophyDisplayStats(undefined, {
        ranks: [],
        storedPeakNetWorth: null,
        claims: [memberClaim],
        starter: isOwnProfile
          ? { ...EMPTY_STARTER_STATS, paidMembership: months }
          : null,
        memberMonths: isOwnProfile ? undefined : months,
      })
      const card = renderCard(member.id, {
        isOwnProfile,
        progress: computeTrophyProgress(member, stats),
        claimedIds: new Set(['member']),
        rewarded: [memberClaim],
      })
      assert.ok(card.includes(`>Member · ${label}</button>`))
      assert.doesNotMatch(card, /1 months|1\/1 month/)

      const badge = getTrophyShowcaseBadge(
        member,
        member.milestones[0],
        stats.paidMembership
      )
      assert.equal(badge.stat, label)
      assert.equal(badge.detail, `Member · ${label}`)
      const pin = renderToStaticMarkup(<ShowcaseBadge badge={badge} />)
      assert.ok(pin.includes(`>· ${label}</span>`))
    }
  })
}

test('unclaimed Member months are visible only to the owner', () => {
  const progress = computeTrophyProgress(member, { paidMembership: 4 })
  const owner = renderCard(member.id, { progress })
  assert.match(owner, /Member · 4 months/)
  assert.match(owner, /Claim Member/)
  assert.equal(renderCard(member.id, { progress, isOwnProfile: false }), '')
})

test('an owner with no paid month sees progress, not "0 months"', () => {
  const progress = computeTrophyProgress(member, { paidMembership: 0 })
  const owner = renderCard(member.id, { progress })
  assert.doesNotMatch(owner, /Member · 0 months|month months/)
  assert.match(owner, /0\/1 month/)
  assert.match(renderCard('starter-trades'), /Next milestone/)
  assert.match(owner, /Member/)
})

test('Member stays in the grid after the last onboarding claim', () => {
  const claims = ONBOARDING_MILESTONES.map(({ definition, milestone }) => ({
    trophyId: definition.id,
    milestoneId: milestone.id,
    claimedTime: 1,
  }))
  const starter = { ...EMPTY_STARTER_STATS, paidMembership: 4 }
  const next = renderToStaticMarkup(
    <TrophyOnboardingSection
      userId="owner"
      starter={starter}
      claims={claims}
      rewarded={claims}
      prizeAccount={loaded}
      claimingId={null}
      onClaim={() => undefined}
    />
  )
  assert.equal(next, '')
  assert.ok(getTrophyDefinitionsFor(true).includes(member))
  const card = renderCard(member.id, {
    progress: computeTrophyProgress(member, starter),
    claimedIds: getClaimedMilestoneIds(claims, member.id),
    rewarded: claims,
  })
  assert.match(card, /Member · 4 months/)
})

test('cut standing explains future and claimed but unpaid rewards without offering Collect', () => {
  assertPaused(renderCard('starter-trades'))
  assertPaused(
    renderCard('starter-limit-orders', {
      prizeAccount: { ...cut, grants: undefined, grantsLoading: true },
    })
  )
  const claimed = renderCard('starter-trades', {
    claimedIds: new Set(['first-trade']),
  })
  assertPaused(claimed)
  assert.doesNotMatch(claimed, /Collect/)
})

test('Legacy Charity, pre-launch steps, paid milestones and visitors have no reward preview', () => {
  const settling = { trophyId: 'account-age', milestoneId: 'settling-in' }
  const paid = { trophyId: 'starter-trades', milestoneId: 'first-trade' }
  const claimedIds = new Set([paid.milestoneId])
  for (const html of [
    renderCard('charity-donated'),
    renderCard(settling.trophyId, {
      claimedIds: new Set([settling.milestoneId]),
      prizeAccount: { ...cut, isStarterAccount: false, noPrize: [settling] },
    }),
    renderCard(paid.trophyId, { claimedIds, rewarded: [paid] }),
    renderCard(paid.trophyId, { claimedIds, isOwnProfile: false }),
  ]) {
    assert.ok(html)
    assert.doesNotMatch(html, /Reward:|No reward|Trophy rewards are paused/)
  }
})

test('full standing keeps the green reward chip', () => {
  const html = renderCard('starter-trades', { prizeAccount: loaded })
  assert.match(html, /<button[^>]*text-teal-700[^>]*>.*Reward:/)
  assert.ok(html.includes(formatMoney(50)))
  assert.doesNotMatch(html, /No reward|Trophy rewards are paused/)
})

test('the ready count links to the next Claim across trophies and tiers', (t) => {
  const trophies: userTrophies.UserTrophies = {
    claims: [],
    starter: EMPTY_STARTER_STATS,
    ranks: [],
    ranksComputedTime: null,
    storedPeakNetWorth: null,
    pins: null,
    league: null,
    season: 1,
    rewarded: [],
    paidPrizes: [],
  }
  t.mock.method(userTrophies, 'useUserTrophies', () => ({ trophies }))
  t.mock.method(userAchievements, 'useUserAchievements', () => ({
    achievements: { totalTradesCount: 25, streakFreezesUsed: 1 },
  }))
  const render = (isOwnProfile = true) =>
    renderToStaticMarkup(
      <TrophiesTab userId="owner" isOwnProfile={isOwnProfile} />
    )
  const checkClaim = (count: number, name: string) => {
    const html = render()
    const target = html.match(
      /<a href="#([^"]+)"[^>]*>(\d+) ready to claim<\/a>/
    )
    assert.ok(target)
    assert.equal(Number(target[2]), count)
    const buttons = html.match(/<button[^>]*>/g) ?? []
    const linked = buttons.filter((b) => b.includes(`id="${target[1]}"`))
    assert.equal(linked.length, 1)
    assert.ok(linked[0].includes(`aria-label="Claim ${name}"`))
    assert.doesNotMatch(linked[0], / disabled=""/)
    return html
  }

  assert.match(checkClaim(4, 'Newcomer'), />Claim all \(4\)<\/button>/)
  trophies.claims.push({
    trophyId: 'account-age',
    milestoneId: 'newcomer',
    claimedTime: 1,
  })
  // Ready tiers take priority over unfinished onboarding.
  assert.match(checkClaim(3, 'Dabbler'), /Claims 2 tiers/)
  trophies.starter = null
  assert.doesNotMatch(
    render(false),
    /ready to claim|aria-label="Claim |Claim all/
  )
  checkClaim(3, 'Dabbler')
  for (const milestoneId of ['rookie', 'dabbler']) {
    trophies.claims.push({
      trophyId: 'total-trades',
      milestoneId,
      claimedTime: 2,
    })
  }
  assert.doesNotMatch(checkClaim(1, 'Close Call'), /Claims \d+ tiers|Claim all/)
  trophies.claims.push({
    trophyId: 'streak-saves',
    milestoneId: 'close-call',
    claimedTime: 3,
  })
  assert.doesNotMatch(render(), /ready to claim|aria-label="Claim |Claim all/)
})

test('Claim all sends only the highest ready tier per trophy and keeps successful payouts after a failure', async () => {
  const ready = getClaimableMilestones(
    { totalTradesCount: 25, streakFreezesUsed: 1, starterTrades: 1 },
    [{ trophyId: 'account-age', milestoneId: 'newcomer', claimedTime: 1 }]
  )
  const targets = getTrophyClaimTargets(ready).map(
    ({ definition, milestone }) => ({
      trophyId: definition.id,
      milestoneId: milestone.id,
    })
  )
  const calls: string[] = []
  const membership = {
    tier: 'plus',
    days: 1,
    grantedDays: 1,
    outcome: 'banked',
  } as const
  const claims: TrophyClaim[] = []
  const result = await claimTrophies(targets, async (target) => {
    calls.push(target.milestoneId)
    if (target.trophyId === 'total-trades') throw new Error('Not reached')
    const newlyClaimed = [{ ...target, claimedTime: 1 }]
    claims.push(...newlyClaimed)
    return {
      newlyClaimed,
      claims: [...claims],
      rewarded: [...claims],
      prize:
        target.trophyId === 'starter-trades'
          ? { mana: 50, freezes: 0, membership: [] }
          : { mana: 0, freezes: 1, membership: [membership] },
      rewardAmount: 50,
    }
  })
  assert.deepEqual(calls, ['first-trade', 'dabbler', 'close-call'])
  assert.deepEqual(result.failures, [
    { target: targets[1], message: 'Not reached' },
  ])
  assert.deepEqual(result.last?.claims, claims)
  assert.deepEqual(result.newlyClaimed, claims)
  assert.deepEqual(result.prize, {
    mana: 50,
    freezes: 1,
    membership: [membership],
  })
})

test('Ready to claim and Next trophy explain paused rewards and still allow claims', () => {
  const web = { isNative: false, isIOS: false, platform: '', version: '' }
  const owner = { ...loaded, standing: getTrophyPrizeStanding('reduced') }
  const onboarding = (claims: TrophyClaim[]) =>
    renderToStaticMarkup(
      <NativeContext.Provider value={web}>
        <TrophyOnboardingSection
          userId="owner"
          starter={EMPTY_STARTER_STATS}
          claims={claims}
          rewarded={[]}
          prizeAccount={owner}
          claimingId={null}
          onClaim={() => undefined}
        />
      </NativeContext.Provider>
    )
  const ready = onboarding([])
  assert.match(ready, /Ready to claim/)
  assertPaused(ready)
  assert.match(ready, /aria-label="Claim Newcomer"/)
  assert.doesNotMatch(ready, / disabled=""/)
  const next = onboarding([
    { trophyId: 'account-age', milestoneId: 'newcomer', claimedTime: 1 },
  ])
  assert.match(next, /Next trophy/)
  assertPaused(next)
})

test('the celebration keeps the claim result and the explainer uses current standing', () => {
  const render = (dialog: TrophyDialog, prizeAccount = cut) => {
    // The modal portal doesn't mount during server rendering.
    const modal = TrophyClaimModal({
      dialog,
      prizeAccount,
      onClose: () => undefined,
      onExplain: () => undefined,
      onPin: () => undefined,
    })
    return renderToStaticMarkup(modal.props.children)
  }
  const first: TrophyDialog = {
    step: 'celebration',
    trophyId: 'starter-trades',
    milestone: getTrophyDefinition('starter-trades')!.milestones[0],
    more: 0,
    prize: EMPTY_CLAIM_PRIZE,
    prizePaused: true,
    first: true,
    collected: false,
  }
  assertPaused(render(first))
  const paid = render({
    ...first,
    prize: { ...EMPTY_CLAIM_PRIZE, mana: 50 },
    prizePaused: false,
  })
  assert.match(paid, /added to your balance/)
  assert.doesNotMatch(paid, /No reward/)
  const explainer = render({ step: 'explainer' })
  assert.match(explainer, /Trophy rewards are paused on your account\./)
  assert.doesNotMatch(explainer, /Some trophies also give/)
  const normal = render({ step: 'explainer' }, loaded)
  assert.match(normal, /Some trophies also give you mana/)
  assert.match(normal, /add it to your collection/)
  assert.doesNotMatch(normal, /Claim one to get its reward|rewards are paused/)
})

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
        onClaimAll={() => undefined}
      />
    )
    const claimAll = starter.match(
      /<button[^>]*>Claim all \(4\)<\/button>/
    )?.[0]
    assert.ok(claimAll)
    assert.equal(claimAll.includes(' disabled=""'), state !== 'ready')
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
