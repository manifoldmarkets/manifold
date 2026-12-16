import { formatMoney } from './util/format'
import { DAY_MS, HOUR_MS } from './util/time'
import {
  EMPTY_STARTER_STATS,
  LEAGUE_SHOWCASE_PIN,
  MAX_SHOWCASE_PINS,
  ONBOARDING_MILESTONES,
  ONBOARDING_ORDER,
  STARTER_STAT_KEYS,
  StarterStats,
  getStarterMilestoneHint,
  getRemainingOnboardingMilestones,
  withoutUnstartedRetired,
  getStarterStatCap,
  TROPHY_DEFINITIONS,
  TROPHY_STAT_KEYS,
  RANKED_TROPHY_DEFINITIONS,
  formatLeagueRemaining,
  getNetWorthStatus,
  getPaidEntitlements,
  getPublicStarterStats,
  getPublicRewarded,
  getClaimedMilestonesUpTo,
  getTrophyCollectPrize,
  PRELAUNCH_HELD_LADDER_IDS,
  PRIVATE_STARTER_STAT_KEYS,
  PUSH_BONUS_MILESTONE,
  isPrizeStandingCut,
  isTrophyPrizePaused,
  resolveTrophyPrizeTier,
  TROPHY_TIER_ORDER,
  getLeagueLevel,
  getHeldTrophyTitles,
  getRankThreshold,
  getTopMilestone,
  hasRankPinArt,
  getTrophyRankTier,
  getTrophyRankTitle,
  TrophyClaim,
  TrophyMilestone,
  TrophyMilestoneRef,
  TrophyPrizeAccount,
  countClaimedMilestones,
  formatMembershipResult,
  getMilestonePrizesFor,
  getTrophyClaimPrize,
  TROPHY_FREEZE_LIMIT,
  getTrophyFreezeRoom,
  getTrophyPrizeStanding,
  getTrophyRewardMultiplier,
  summarizeMembershipResults,
  toPrizeTotal,
  getTrophyDefinitionsFor,
  getTrophyDisplayStats,
  isStarterLesson,
  isStarterTrophy,
  starterTrophiesLaunched,
  countEarnedMilestones,
  countReachedMilestones,
  getAccountAnniversaryTime,
  getAutomaticClaims,
  getNoPrizeMilestones,
  mergeTrophyClaims,
  countUnclaimedReachedMilestones,
  formatTrophyValue,
  getHighestClaimedMilestone,
  getClaimableMilestones,
  getClaimableOnboardingMilestones,
  getNextOnboardingMilestone,
  getHighestMilestone,
  getMaxShowcasePins,
  getMilestonesToClaim,
  getNextMilestone,
  getShowcasePinsError,
  getTrophyDefinition,
  getTrophyIdFromPin,
  getTrophyPinId,
  getTrophyStatValue,
  selectTrophyUnlockToasts,
} from './trophies'
import {
  EMPTY_PRIZE_TOTAL,
  applyPrizeStanding,
  getMilestonePrize,
  isEmptyPrizeTotal,
  totalPrizes,
} from './trophy-prizes'
import { EFFECTIVE_TIER_ORDER } from './supporter-config'

const claim = (trophyId: string, milestoneId: string): TrophyClaim => ({
  trophyId,
  milestoneId,
  claimedTime: 0,
})

const netWorth = getTrophyDefinition('net-worth')!

describe('trophy definitions', () => {
  it('have unique, slug-shaped trophy ids', () => {
    const ids = TROPHY_DEFINITIONS.map((d) => d.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]+$/)
  })

  it('have unique, slug-shaped milestone ids within each trophy', () => {
    for (const def of TROPHY_DEFINITIONS) {
      const ids = def.milestones.map((m) => m.id)
      expect(new Set(ids).size).toBe(ids.length)
      for (const id of ids) expect(id).toMatch(/^[a-z0-9-]+$/)
    }
  })

  it('have strictly ascending, finite, non-negative thresholds', () => {
    for (const def of TROPHY_DEFINITIONS) {
      expect(def.milestones.length).toBeGreaterThan(0)
      def.milestones.forEach((m, i) => {
        expect(Number.isFinite(m.threshold)).toBe(true)
        expect(m.threshold).toBeGreaterThanOrEqual(0)
        if (i > 0) {
          expect(m.threshold).toBeGreaterThan(def.milestones[i - 1].threshold)
        }
      })
    }
  })

  it('assigns the Spectrum in order on every main ladder', () => {
    const spectrum = [
      'green',
      'teal',
      'blue',
      'indigo',
      'purple',
      'pink',
      'crimson',
      'orange',
      'gold',
      'prismatic',
    ]
    expect(TROPHY_TIER_ORDER).toEqual([...spectrum].reverse())
    for (const def of TROPHY_DEFINITIONS) {
      if (isStarterTrophy(def)) continue
      const expected =
        def.id === 'net-worth'
          ? spectrum.filter((t) => t !== 'teal')
          : def.id === 'charity-donated'
          ? ['green', 'blue', 'purple', 'crimson', 'gold', 'prismatic']
          : def.id === 'streak-saves'
          ? ['teal']
          : spectrum
      expect(def.milestones.map((m) => m.tier)).toEqual(expected)
    }
  })

  it('never steps down a colour within a ladder', () => {
    const spectrum: string[] = [...TROPHY_TIER_ORDER].reverse()
    for (const def of TROPHY_DEFINITIONS) {
      const steps = def.milestones.map((m) => spectrum.indexOf(m.tier))
      expect([def.id, Math.min(...steps) >= 0]).toEqual([def.id, true])
      expect([def.id, steps]).toEqual([
        def.id,
        [...steps].sort((a, b) => a - b),
      ])
    }
  })

  it('counts 14 lifetime trophies and 14 getting started trophies', () => {
    const count = (defs: typeof TROPHY_DEFINITIONS) => [
      defs.length,
      defs.reduce((sum, d) => sum + d.milestones.length, 0),
    ]
    expect(
      count(TROPHY_DEFINITIONS.filter((d) => !isStarterTrophy(d)))
    ).toEqual([14, 126])
    expect(count(TROPHY_DEFINITIONS.filter(isStarterTrophy))).toEqual([14, 29])
    expect(count(TROPHY_DEFINITIONS)).toEqual([28, 155])
    expect(ONBOARDING_MILESTONES).toHaveLength(30)
  })

  it('only measure known stats', () => {
    const keys = new Set<string>(TROPHY_STAT_KEYS)
    for (const def of TROPHY_DEFINITIONS)
      expect(keys.has(def.statKey)).toBe(true)
  })
})

describe('nightly ranks', () => {
  it('ranks exactly the nine ranked trophies', () => {
    expect(RANKED_TROPHY_DEFINITIONS.map((d) => d.id)).toEqual([
      'net-worth',
      'prediction-streak',
      'profitable-markets',
      'markets-created',
      'creator-traders',
      'liked-comments',
      'leagues',
      'best-season',
      'charity-giveaways',
    ])
    // Legacy Charity can't grow any more, so it has no ranks.
    expect(getTrophyDefinition('charity-donated')?.ranked).toBeFalsy()
  })

  it.each([
    [1, 'crown'],
    [2, 'mega'],
    [5, 'mega'],
    [6, 'super'],
    [25, 'super'],
    [26, null],
    [0, null],
    [-1, null],
    [1.5, null],
    [NaN, null],
    [null, null],
    [undefined, null],
  ] as const)('maps rank %s to %s', (rank, tier) => {
    expect(getTrophyRankTier(rank)).toBe(tier)
  })

  it('names ranks after the top milestone and orders held titles by rank then trophy order', () => {
    const rank = (trophyId: string, rank: number) => ({
      trophyId,
      rank,
      value: 500_000,
    })
    const held = getHeldTrophyTitles([
      rank('net-worth', 12),
      rank('unknown-trophy', 1),
      rank('total-trades', 1),
      rank('leagues', 5),
      rank('liked-comments', 3),
      rank('markets-created', 3),
      rank('prediction-streak', 1),
      rank('creator-traders', 26),
    ])
    expect(held.map((h) => h.title)).toEqual([
      '#1 Phoenix',
      'Mega Titan',
      'Mega Pundit',
      'Mega GOAT',
      'Super Whale',
    ])
    expect(held[4]).toEqual({
      definition: netWorth,
      tier: 'super',
      rank: 12,
      value: 500_000,
      milestone: getTopMilestone(netWorth),
      title: 'Super Whale',
    })
    expect(getTrophyRankTitle(netWorth, 'mega', 500_000)).toBe('Mega Whale')
    expect(getTrophyRankTitle(netWorth, 'crown', 600_000)).toBe('#1 Whale')
  })

  // Tod, 29 Nov: the top 25 rank whatever tier they're at.
  it('names a rank after the tier the score has reached, and keeps the pin art for the top tier', () => {
    const charity = getTrophyDefinition('charity-giveaways')!
    expect(getRankThreshold(charity)).toBe(100)
    expect(getRankThreshold(netWorth)).toBe(2_500)
    const [angel, saint] = getHeldTrophyTitles([
      { trophyId: 'charity-giveaways', rank: 20, value: 80_000 },
    ]).concat(
      getHeldTrophyTitles([
        { trophyId: 'charity-giveaways', rank: 3, value: 287_000 },
      ])
    )
    expect(angel.title).toBe('Super Guardian Angel')
    expect(angel.milestone.id).toBe('guardian-angel')
    expect(saint.title).toBe('Mega Saint')
    expect(getTrophyRankTitle(charity, 'crown', 100)).toBe('#1 Entry Holder')
    expect(getTrophyRankTitle(charity, 'super', 99_999.99)).toBe(
      'Super Guardian Angel'
    )
    expect(getTrophyRankTitle(charity, 'super', NaN)).toBe(
      'Super Charity Giveaways'
    )
    expect(hasRankPinArt(charity, 100_000)).toBe(true)
    expect(hasRankPinArt(charity, 99_999)).toBe(false)
    expect(hasRankPinArt(netWorth, 499_999)).toBe(false)
    expect(hasRankPinArt(charity, Infinity)).toBe(false)
    expect(hasRankPinArt(charity, -Infinity)).toBe(false)
    expect(hasRankPinArt(charity, NaN)).toBe(false)
  })
})

describe('league level', () => {
  const leagues = getTrophyDefinition('leagues')!
  it.each([
    [0, 0, 0, 0, 0, 0, 'No Silver season yet'],
    [1, 0, 0, 0, 0, 1, 'Silver'],
    [2, 2, 0, 0, 0, 2, 'Gold'],
    [3, 3, 2, 0, 0, 3, 'Platinum'],
    [3, 3, 2, 1, 0, 4, 'Diamond'],
    [3, 3, 2, 1, 1, 5, '1 Masters season'],
    [8, 8, 8, 8, 8, 12, '8 Masters seasons'],
    [-1, -1, NaN, Infinity, -Infinity, 0, 'No Silver season yet'],
    [1, 1, 0, 0, -1, 2, 'Gold'],
  ] as const)(
    'maps season counts %s/%s/%s/%s/%s to level %s',
    (silver, gold, platinum, diamond, masters, expected, label) => {
      const level = getLeagueLevel({
        seasonsSilverOrHigher: silver,
        seasonsGoldOrHigher: gold,
        seasonsPlatinumOrHigher: platinum,
        seasonsDiamondOrHigher: diamond,
        seasonsMasters: masters,
      })
      expect(level).toBe(expected)
      expect(formatTrophyValue(leagues, level)).toBe(label)
    }
  )

  it('counts actual Masters seasons still needed from every lower division', () => {
    expect(formatLeagueRemaining(0, 1)).toBe('a Silver season')
    expect(formatLeagueRemaining(1, 2)).toBe('a Gold season')
    expect(formatLeagueRemaining(2, 3)).toBe('a Platinum season')
    expect(formatLeagueRemaining(3, 4)).toBe('a Diamond season')
    expect(formatLeagueRemaining(0, 5)).toBe('1 more Masters season')
    expect(formatLeagueRemaining(5, 7)).toBe('2 more Masters seasons')
  })
})

describe('progress', () => {
  it('shows known trophy stats while achievements are unavailable', () => {
    const trophies = {
      claims: [],
      starter: EMPTY_STARTER_STATS,
      storedPeakNetWorth: 600_000,
      ranks: [{ trophyId: 'net-worth', rank: 1, value: 510_000 }],
    }
    const stats = getTrophyDisplayStats(undefined, trophies)
    expect(stats.netWorth).toBeUndefined()
    expect(stats.peakNetWorth).toBe(600_000)
    expect(stats.starterTrades).toBe(0)
    expect(stats.totalTradesCount).toBeUndefined()
    expect(
      getTrophyDisplayStats(undefined, {
        ...trophies,
        storedPeakNetWorth: null,
      }).peakNetWorth
    ).toBe(510_000)
    expect(
      getTrophyDisplayStats(undefined, undefined).peakNetWorth
    ).toBeUndefined()
  })

  it('uses the higher Net Worth peak as trophies and achievements refresh independently', () => {
    const achievements = {
      netWorth: 5_000,
      peakNetWorth: 499_999,
      totalTradesCount: 12,
    }
    const starter = {
      ...EMPTY_STARTER_STATS,
      starterTrades: 3,
      starterMarkets: 2,
      starterDays: 1,
    }
    const trophies = {
      claims: [],
      starter,
      storedPeakNetWorth: null,
      ranks: [{ trophyId: 'liked-comments', rank: 1, value: 900_000 }],
    }
    expect(getTrophyDisplayStats(achievements, trophies)).toEqual({
      ...achievements,
      ...starter,
    })

    const refreshedTrophies = {
      ...trophies,
      ranks: [
        ...trophies.ranks,
        { trophyId: 'net-worth', rank: 1, value: 500_000 },
      ],
    }
    expect(
      getTrophyDisplayStats(achievements, {
        ...trophies,
        storedPeakNetWorth: 505_000,
      }).peakNetWorth
    ).toBe(505_000)
    const stats = getTrophyDisplayStats(achievements, refreshedTrophies)
    expect(stats.peakNetWorth).toBe(500_000)
    expect(
      getClaimableMilestones(stats, [], [netWorth]).map((m) => m.milestone.id)
    ).toEqual(['minnow', 'pufferfish'])

    const refreshedAchievements = { ...achievements, peakNetWorth: 510_000 }
    expect(
      getTrophyDisplayStats(refreshedAchievements, refreshedTrophies)
        .peakNetWorth
    ).toBe(510_000)
  })

  it('treats missing and non-finite stats as zero', () => {
    expect(getTrophyStatValue(netWorth, {})).toBe(0)
    expect(getTrophyStatValue(netWorth, { netWorth: NaN })).toBe(0)
    expect(getTrophyStatValue(netWorth, { netWorth: Infinity })).toBe(0)
  })

  it('finds the highest and next milestone at a threshold boundary', () => {
    expect(getHighestMilestone(netWorth, 2_499)).toBeNull()
    expect(getNextMilestone(netWorth, 2_499)?.id).toBe('minnow')
    expect(getHighestMilestone(netWorth, 2_500)?.id).toBe('minnow')
    expect(getNextMilestone(netWorth, 2_500)?.id).toBe('pufferfish')
    expect(getHighestMilestone(netWorth, 1e12)?.id).toBe('whale')
    expect(getNextMilestone(netWorth, 1e12)).toBeNull()
  })

  it('counts the zero-threshold milestone as reached for every account', () => {
    // Account age "Newcomer" has threshold 0.
    expect(countReachedMilestones({})).toBe(1)
  })
})

describe('claims', () => {
  it('claims the requested milestone and every lower one once reached', () => {
    const toClaim = getMilestonesToClaim(netWorth, 'swordfish', 30_000)
    expect(toClaim?.map((m) => m.id)).toEqual([
      'minnow',
      'pufferfish',
      'goldfish',
      'swordfish',
    ])
  })

  it('refuses a milestone that has not been reached, or does not exist', () => {
    expect(getMilestonesToClaim(netWorth, 'shark', 99_999)).toBeNull()
    expect(getMilestonesToClaim(netWorth, 'not-a-milestone', 1e12)).toBeNull()
  })

  it('ignores claims of trophies or milestones that are no longer defined', () => {
    const claims = [
      claim('net-worth', 'minnow'),
      claim('net-worth', 'minnow'),
      claim('net-worth', 'retired-milestone'),
      claim('retired-trophy', 'minnow'),
    ]
    expect(countClaimedMilestones(claims)).toBe(1)
    expect(getHighestClaimedMilestone(netWorth, claims)?.id).toBe('minnow')
  })

  it('takes the highest claimed milestone by threshold, not by order', () => {
    const claims = [claim('net-worth', 'shark'), claim('net-worth', 'minnow')]
    expect(getHighestClaimedMilestone(netWorth, claims)?.id).toBe('shark')
  })

  it('counts reached milestones that are not claimed yet', () => {
    const stats = { netWorth: 30_000 }
    // Four Net Worth milestones plus Newcomer are reached.
    expect(countUnclaimedReachedMilestones(stats, [])).toBe(5)
    expect(
      countUnclaimedReachedMilestones(stats, [
        claim('net-worth', 'minnow'),
        claim('account-age', 'newcomer'),
      ])
    ).toBe(3)
  })

  it('counts a claimed milestone as earned after its stat drops', () => {
    const stats = { netWorth: 30_000 }
    expect(countEarnedMilestones(stats, [])).toBe(5)
    // Lucky (10 profitable markets) stays earned once claimed.
    expect(
      countEarnedMilestones(stats, [claim('profitable-markets', 'lucky')])
    ).toBe(6)
    expect(countEarnedMilestones(stats, [claim('net-worth', 'minnow')])).toBe(5)
  })
})

describe('claimable milestones', () => {
  it('returns no pairs when no threshold has been reached', () => {
    expect(getClaimableMilestones({ netWorth: 2_499 }, [], [netWorth])).toEqual(
      []
    )
  })

  it('returns the reached, unclaimed pairs even with retired claim ids', () => {
    const stats = { netWorth: 30_000 }
    const claims = [
      claim(netWorth.id, 'minnow'),
      claim(netWorth.id, 'retired-milestone'),
      claim('retired-trophy', 'goldfish'),
    ]
    const ready = getClaimableMilestones(stats, claims, [netWorth])
    expect(ready).toEqual([
      { definition: netWorth, milestone: netWorth.milestones[1] },
      { definition: netWorth, milestone: netWorth.milestones[2] },
      { definition: netWorth, milestone: netWorth.milestones[3] },
    ])
    expect(ready).toHaveLength(
      countUnclaimedReachedMilestones(stats, claims, [netWorth])
    )
  })

  it.each([false, true])(
    'matches the badge count with starter eligibility %s',
    (starter) => {
      const stats = { starterTrades: 3, netWorth: 2_500 }
      const claims = [claim('starter-trades', 'first-trade')]
      const defs = getTrophyDefinitionsFor(starter)
      const ready = getClaimableMilestones(stats, claims, defs)
      expect(ready.map(({ milestone }) => milestone.id)).toEqual([
        ...(starter ? ['hat-trick'] : []),
        'minnow',
        'newcomer',
      ])
      expect(ready).toHaveLength(
        countUnclaimedReachedMilestones(stats, claims, defs)
      )
    }
  )
})

describe('trophy unlock toasts', () => {
  const stats = { netWorth: 30_000, totalTradesCount: 100 }
  const ready = getClaimableMilestones(
    stats,
    [],
    getTrophyDefinitionsFor(false)
  )

  it('keeps historical milestones out of claim counts and toasts across setup', () => {
    const stats = {
      longestBettingStreak: 200,
      leagueLevel: 1,
      bestSeasonEarnings: 250,
      streakFreezesUsed: 1,
    }
    const claims = [claim('account-age', 'newcomer')]
    const pending = getClaimableMilestones(
      stats,
      claims,
      getTrophyDefinitionsFor(false)
    )
    const { newKeys } = selectTrophyUnlockToasts(pending, new Set())
    expect(newKeys).toEqual(['streak-saves/close-call'])

    const held = getClaimableMilestones(
      { ...stats, longestBettingStreak: 120 },
      claims
    )
      .filter(({ definition }) =>
        PRELAUNCH_HELD_LADDER_IDS.includes(definition.id)
      )
      .map(({ definition, milestone }) => claim(definition.id, milestone.id))
    const after = getClaimableMilestones(
      stats,
      [...claims, ...held],
      getTrophyDefinitionsFor(true)
    )
    expect(selectTrophyUnlockToasts(after, new Set(newKeys)).newKeys).toEqual([
      'prediction-streak/wildfire',
    ])
  })

  it('selects the highest new milestone per trophy regardless of input order', () => {
    const { milestones, moreCount } = selectTrophyUnlockToasts(
      [...ready].reverse(),
      new Set()
    )
    expect(milestones.map(({ milestone }) => milestone.id)).toEqual([
      'newcomer',
      'regular',
      'swordfish',
    ])
    expect(moreCount).toBe(0)
  })

  it('skips seen keys before choosing the highest milestone', () => {
    const seen = new Set([
      'net-worth/swordfish',
      'total-trades/rookie',
      'total-trades/regular',
      'total-trades/dabbler',
    ])
    const { milestones, newKeys, moreCount } = selectTrophyUnlockToasts(
      ready,
      seen
    )
    expect(milestones.map(({ milestone }) => milestone.id)).toEqual([
      'goldfish',
      'newcomer',
    ])
    expect(newKeys).toEqual([
      'net-worth/minnow',
      'net-worth/pufferfish',
      'net-worth/goldfish',
      'account-age/newcomer',
    ])
    expect(moreCount).toBe(0)
  })

  it('caps individual toasts at three and counts remaining trophies once each', () => {
    const many = getClaimableMilestones(
      { ...stats, starterTrades: 3, starterMarkets: 10 },
      [],
      getTrophyDefinitionsFor(true)
    )
    const { milestones, moreCount, newKeys } = selectTrophyUnlockToasts(
      many,
      new Set()
    )
    expect(milestones.map(({ milestone }) => milestone.id)).toEqual([
      'hat-trick',
      'explorer',
      'swordfish',
    ])
    expect(moreCount).toBe(2)
    expect(newKeys).toHaveLength(many.length)
    expect(selectTrophyUnlockToasts(many, new Set(newKeys))).toEqual({
      milestones: [],
      moreCount: 0,
      newKeys: [],
    })
  })
})

describe('account anniversaries', () => {
  it('match Postgres interval addition, in UTC', () => {
    const at = (s: string) => new Date(s).valueOf()
    expect(getAccountAnniversaryTime(at('2023-03-01T00:00:00Z'), 1)).toBe(
      at('2024-03-01T00:00:00Z')
    )
    expect(getAccountAnniversaryTime(at('2024-01-31T12:00:00Z'), 1 / 12)).toBe(
      at('2024-02-29T12:00:00Z')
    )
    expect(getAccountAnniversaryTime(at('2023-01-31T12:00:00Z'), 1 / 4)).toBe(
      at('2023-04-30T12:00:00Z')
    )
    expect(getAccountAnniversaryTime(at('2024-08-31T12:00:00Z'), 3 / 2)).toBe(
      at('2026-02-28T12:00:00Z')
    )
    // A Feb 29 signup turns one on Feb 28, and four on Feb 29.
    expect(getAccountAnniversaryTime(at('2024-02-29T12:00:00Z'), 1)).toBe(
      at('2025-02-28T12:00:00Z')
    )
    expect(getAccountAnniversaryTime(at('2024-02-29T12:00:00Z'), 4)).toBe(
      at('2028-02-29T12:00:00Z')
    )
    expect(getAccountAnniversaryTime(at('2021-12-31T23:59:59.5Z'), 0)).toBe(
      at('2021-12-31T23:59:59.5Z')
    )
  })
})

describe('showcase pins', () => {
  const claimsOf = (n: number) =>
    TROPHY_DEFINITIONS.flatMap((d) =>
      d.milestones.map((m) => claim(d.id, m.id))
    ).slice(0, n)

  it('unlocks pin slots at 0, 10 and 25 claimed milestones', () => {
    expect(getMaxShowcasePins(0)).toBe(1)
    expect(getMaxShowcasePins(9)).toBe(1)
    expect(getMaxShowcasePins(10)).toBe(2)
    expect(getMaxShowcasePins(24)).toBe(2)
    expect(getMaxShowcasePins(25)).toBe(3)
    expect(getMaxShowcasePins(10_000)).toBe(MAX_SHOWCASE_PINS)
  })

  it('round-trips trophy pin ids', () => {
    expect(getTrophyIdFromPin(getTrophyPinId('net-worth'))).toBe('net-worth')
    expect(getTrophyIdFromPin(LEAGUE_SHOWCASE_PIN)).toBeNull()
  })

  it('accepts claimed trophies and the league badge within the slot limit', () => {
    const claims = claimsOf(25)
    const pinned = getTrophyPinId(claims[0].trophyId)
    expect(getShowcasePinsError([], [])).toBeNull()
    expect(getShowcasePinsError([pinned], claims)).toBeNull()
    expect(
      getShowcasePinsError([pinned, LEAGUE_SHOWCASE_PIN], claims)
    ).toBeNull()
  })

  it('rejects unclaimed, unknown, duplicate and excess pins', () => {
    const one = [claim('net-worth', 'minnow')]
    expect(
      getShowcasePinsError([getTrophyPinId('liked-comments')], one)
    ).not.toBeNull()
    expect(getShowcasePinsError(['trophy-nope'], one)).not.toBeNull()
    expect(getShowcasePinsError(['something-else'], one)).not.toBeNull()
    expect(
      getShowcasePinsError(
        [getTrophyPinId('net-worth'), getTrophyPinId('net-worth')],
        one
      )
    ).not.toBeNull()
    // One claim unlocks one slot.
    expect(
      getShowcasePinsError(
        [getTrophyPinId('net-worth'), LEAGUE_SHOWCASE_PIN],
        one
      )
    ).not.toBeNull()
  })
})

describe('Net Worth status', () => {
  const claims = [claim('net-worth', 'orca')]
  it.each([
    [510_000, 'whale', null],
    [250_000, 'orca', null],
    [5_000, 'pufferfish', 'orca'],
    [2_499, null, 'orca'],
  ] as const)(
    'shows the current tier at %s and keeps a higher best as history',
    (value, current, best) => {
      const stats = { netWorth: value, peakNetWorth: 251_000 }
      const status = getNetWorthStatus(stats, claims)
      expect(status.current?.id ?? null).toBe(current)
      expect(status.previousBest?.id ?? null).toBe(best)
      expect(countEarnedMilestones(stats, claims, [netWorth])).toBe(
        countReachedMilestones(stats, [netWorth])
      )
    }
  )

  it('keeps the best from the stored peak even if only Minnow was claimed', () => {
    const status = getNetWorthStatus({ netWorth: 0, peakNetWorth: 250_000 }, [
      claim('net-worth', 'minnow'),
    ])
    expect(status.current).toBeNull()
    expect(status.previousBest?.id).toBe('orca')
  })
})

describe('formatTrophyValue', () => {
  it('shows whole numbers, rounded down', () => {
    expect(formatTrophyValue(netWorth, 360.867)).toBe('360')
    expect(formatTrophyValue(netWorth, 360_867)).toBe('360K')
    expect(formatTrophyValue(netWorth, 2_500_000)).toBe('2.5M')
    expect(formatTrophyValue(netWorth, 12_000)).toBe('12K')
    const charity = getTrophyDefinition('charity-donated')!
    expect(formatTrophyValue(charity, 12.5)).toBe('$12')
    const comments = getTrophyDefinition('liked-comments')!
    expect(formatTrophyValue(comments, 1234)).toBe('1,234')
  })

  it('never shows a threshold not yet reached, or 0 still to go', () => {
    expect(formatTrophyValue(netWorth, 9_999.75)).toBe('9.9K')
    expect(formatTrophyValue(netWorth, 0.25, 'up')).toBe('1')
    const charity = getTrophyDefinition('charity-donated')!
    expect(formatTrophyValue(charity, 9.75)).toBe('$9')
    expect(formatTrophyValue(charity, 0.25, 'up')).toBe('$1')
  })
})

// Tod, 29 Nov: trophy freezes fill up to 30 held, on every trophy.
describe('freeze limit in prize previews', () => {
  const account = (freezeRoom?: number) => ({
    isStarterAccount: true,
    noPrize: [],
    standing: getTrophyPrizeStanding('free'),
    freezeRoom,
  })
  const freezes = (id: string, room?: number) => {
    const def = getTrophyDefinition(id)!
    return getMilestonePrizesFor(
      def,
      def.milestones.slice(0, 4),
      account(room)
    ).map((p) => `${p.milestone.id}:${p.prize.freezes}`)
  }

  it('fills the room lowest milestone first, and drops a milestone left with nothing', () => {
    expect(freezes('total-trades', 1)).toEqual([
      'rookie:1',
      'regular:0', // still a day of Plus
      'enthusiast:0',
    ])
    expect(freezes('total-trades', 0)).toEqual(['regular:0', 'enthusiast:0'])
    // No room given: no limit applied here.
    expect(freezes('total-trades')).toEqual([
      'rookie:1',
      'dabbler:1',
      'regular:1',
      'enthusiast:0',
    ])
  })

  it('holds Getting Started trophies to it too', () => {
    expect(freezes('starter-days', 0)[0]).toBe('back-again:0')
  })

  it('splits a two-freeze milestone, and treats a bad room as none', () => {
    const streak = getTrophyDefinition('prediction-streak')!
    const bonfire = streak.milestones.find((m) => m.id === 'bonfire')!
    const of = (room: number) =>
      getMilestonePrizesFor(streak, [bonfire], account(room))[0]?.prize.freezes
    expect(of(1)).toBe(1)
    expect(of(5)).toBe(2)
    expect(of(-3)).toBe(0)
    expect(of(NaN)).toBe(0)
    expect(of(1.7)).toBe(1)
  })

  it.each([
    [0, 30],
    [29, 1],
    [30, 0],
    [45, 0],
    [NaN, 30],
  ] as const)('holding %s leaves room for %s', (held, room) => {
    expect(TROPHY_FREEZE_LIMIT).toBe(30)
    expect(getTrophyFreezeRoom(held)).toBe(room)
  })
})

describe('getting started trophies', () => {
  const starterDefs = TROPHY_DEFINITIONS.filter(isStarterTrophy)

  it.each([
    ['restricted', 0],
    ['reduced', 0.2],
    ['free', 1],
    ['basic', 1],
    ['plus', 1],
    ['premium', 1],
  ] as const)('gives the %s tier a %s× trophy reward', (tier, multiplier) => {
    expect(getTrophyRewardMultiplier(tier)).toBe(multiplier)
  })

  it('lists every starter milestone and Newcomer, with prizes only outside the lessons', () => {
    expect(starterDefs.length).toBeGreaterThan(0)
    for (const def of TROPHY_DEFINITIONS) {
      for (const m of def.milestones) {
        const onboarding =
          isStarterTrophy(def) ||
          (def.id === 'account-age' && m.id === 'newcomer')
        expect(
          ONBOARDING_MILESTONES.some(
            ({ definition, milestone }) =>
              definition.id === def.id && milestone.id === m.id
          )
        ).toBe(onboarding)
        if (onboarding) {
          const prize = totalPrizes([
            getMilestonePrize(def.id, m, { isStarterAccount: true }),
          ])
          expect([def.id, m.id, isEmptyPrizeTotal(prize)]).toEqual([
            def.id,
            m.id,
            isStarterLesson(def),
          ])
        }
      }
    }
  })

  it('measure only the live starter stats, one trophy per stat', () => {
    const keys = new Set<string>(STARTER_STAT_KEYS)
    for (const def of TROPHY_DEFINITIONS) {
      expect(keys.has(def.statKey)).toBe(isStarterTrophy(def))
    }
    expect(starterDefs.map((d) => d.statKey).sort()).toEqual(
      [...STARTER_STAT_KEYS].sort()
    )
    expect(Object.keys(EMPTY_STARTER_STATS)).toEqual([...STARTER_STAT_KEYS])
    expect(new Set(Object.values(EMPTY_STARTER_STATS))).toEqual(new Set([0]))
  })

  it('use the top milestone for each starter stat threshold', () => {
    expect(
      Object.fromEntries(
        STARTER_STAT_KEYS.map((key) => [key, getStarterStatCap(key)])
      )
    ).toEqual({
      starterTrades: 25,
      starterMarkets: 50,
      starterDays: 10,
      starterViews: 50,
      starterWins: 3,
      topicsFollowed: 3,
      starterSells: 1,
      starterLimitOrders: 1,
      pushEnabled: 1,
      starterPopularMarkets: 1,
      starterReferrals: 1,
      questsOpened: 1,
      loanChestViewed: 1,
      paidMembership: 1,
    })
  })

  it('launch at the configured time and stay off with no start time', () => {
    const start = Date.UTC(2026, 11, 1)
    expect(starterTrophiesLaunched(start - 1, start)).toBe(false)
    expect(starterTrophiesLaunched(start, start)).toBe(true)
    expect(starterTrophiesLaunched(start + 1, start)).toBe(true)
    expect(starterTrophiesLaunched(start, null)).toBe(false)
    expect(starterTrophiesLaunched(NaN, start)).toBe(false)
  })

  it('hides only starter and pre-launch held ladders until backfill finishes', () => {
    const pending = getTrophyDefinitionsFor(false)
    expect(pending.some(isStarterTrophy)).toBe(false)
    expect(
      TROPHY_DEFINITIONS.filter(
        (d) => !isStarterTrophy(d) && !pending.includes(d)
      ).map((d) => d.id)
    ).toEqual(PRELAUNCH_HELD_LADDER_IDS)
    expect(getTrophyDefinitionsFor(true)).toEqual(TROPHY_DEFINITIONS)
    // Visitors get no starter stats but still see the held ladders.
    const visitor = getTrophyDefinitionsFor(false, true)
    expect(visitor.some(isStarterTrophy)).toBe(false)
    const publicCards = getTrophyDefinitionsFor(false, true, {
      publicClaims: [
        { trophyId: 'starter-quests', milestoneId: 'open-quests' },
        { trophyId: 'starter-views', milestoneId: 'look-around' },
        { trophyId: 'starter-loan-chest', milestoneId: 'unknown' },
      ],
    })
    expect(publicCards.filter(isStarterTrophy).map((d) => d.id)).toEqual([
      'starter-views',
      'starter-quests',
    ])
    expect(
      PRELAUNCH_HELD_LADDER_IDS.every((id) => visitor.some((d) => d.id === id))
    ).toBe(true)
  })

  it('claiming a higher starter milestone pays the lower ones too', () => {
    const trades = getTrophyDefinition('starter-trades')!
    const hatTrick = trades.milestones.find((m) => m.id === 'hat-trick')!
    const account = (tier: 'free' | 'reduced'): TrophyPrizeAccount => ({
      isStarterAccount: true,
      noPrize: [],
      standing: getTrophyPrizeStanding(tier),
    })
    const toClaim = getMilestonesToClaim(trades, 'getting-going', 10)
    expect(toClaim?.map((m) => m.id)).toEqual([
      'first-trade',
      'hat-trick',
      'high-five',
      'getting-going',
    ])
    expect(
      getMilestonesToClaim(trades, 'hat-trick', 3)?.map((m) => m.id)
    ).toEqual(['first-trade', 'hat-trick'])
    // M50 + M50.
    expect(getTrophyClaimPrize(trades, hatTrick, [], account('free'))).toEqual({
      mana: 100,
      freezes: 0,
      membership: [],
    })
    // First Trade is paid already; a bonus-blocked account's prize waits.
    expect(
      getTrophyClaimPrize(
        trades,
        hatTrick,
        [claim(trades.id, 'first-trade')],
        account('reduced')
      )
    ).toEqual({ mana: 0, freezes: 0, membership: [] })
  })
})

describe('trophy claim prizes', () => {
  const account = (
    tier: (typeof EFFECTIVE_TIER_ORDER)[number],
    isStarterAccount = false
  ): TrophyPrizeAccount => ({
    isStarterAccount,
    noPrize: [],
    standing: getTrophyPrizeStanding(tier),
  })
  const trades = getTrophyDefinition('total-trades')!
  const milestone = (id: string) => trades.milestones.find((m) => m.id === id)!

  it('pays the colour schedule for a claim and every unpaid lower milestone', () => {
    // green and teal: a freeze each. blue: a freeze and a day of Plus.
    // indigo: M50 and two days of Plus.
    expect(
      getTrophyClaimPrize(trades, milestone('enthusiast'), [], account('free'))
    ).toEqual({
      mana: 50,
      freezes: 3,
      membership: [
        { tier: 'basic', days: 1 },
        { tier: 'basic', days: 2 },
      ],
    })
  })

  it('pays each milestone once: paid ones are left out of a later claim', () => {
    const rewarded = [
      claim(trades.id, 'rookie'),
      claim(trades.id, 'regular'),
      // Another trophy's payment doesn't count.
      claim('liked-comments', 'chatterbox'),
    ]
    expect(
      getTrophyClaimPrize(
        trades,
        milestone('enthusiast'),
        rewarded,
        account('free')
      )
    ).toEqual({
      mana: 50,
      freezes: 1,
      membership: [{ tier: 'basic', days: 2 }],
    })
    const all = trades.milestones.map((m) => claim(trades.id, m.id))
    for (const m of trades.milestones) {
      expect(getTrophyClaimPrize(trades, m, all, account('free'))).toEqual(
        EMPTY_PRIZE_TOTAL
      )
    }
  })

  it('collects only for claimed milestones when collecting on an earlier claim', () => {
    // Claimed before prizes, with a gap: Dabbler was never claimed.
    const claimed = new Set(['rookie', 'regular', 'enthusiast'])
    expect(
      getClaimedMilestonesUpTo(trades, milestone('regular'), claimed).map(
        (m) => m.id
      )
    ).toEqual(['rookie', 'regular'])
    // Rookie's freeze, and Regular's freeze and day of Plus. Not Dabbler's
    // freeze, which a fresh claim of Regular would also collect.
    const collect = (rewarded: TrophyClaim[]) =>
      getTrophyCollectPrize(
        trades,
        milestone('regular'),
        claimed,
        rewarded,
        account('free')
      )
    expect(collect([])).toEqual({
      mana: 0,
      freezes: 2,
      membership: [{ tier: 'basic', days: 1 }],
    })
    expect(
      getTrophyClaimPrize(trades, milestone('regular'), [], account('free'))
        .freezes
    ).toBe(3)
    // Paid ones are left out, as for a claim.
    expect(collect([claim(trades.id, 'rookie')]).freezes).toBe(1)
    expect(
      collect([claim(trades.id, 'rookie'), claim(trades.id, 'regular')])
    ).toEqual(EMPTY_PRIZE_TOTAL)
    // Nothing claimed, nothing to collect.
    expect(
      getTrophyCollectPrize(
        trades,
        milestone('regular'),
        new Set(),
        [],
        account('free')
      )
    ).toEqual(EMPTY_PRIZE_TOTAL)
    // With no gap it is the same as a claim.
    const all = new Set(trades.milestones.map((m) => m.id))
    for (const m of trades.milestones) {
      expect(
        getTrophyCollectPrize(trades, m, all, [], account('free'))
      ).toEqual(getTrophyClaimPrize(trades, m, [], account('free')))
    }
  })

  it('never pays for milestones above the one claimed', () => {
    expect(
      getTrophyClaimPrize(trades, milestone('rookie'), [], account('free'))
    ).toEqual({ mana: 0, freezes: 1, membership: [] })
  })

  it('cuts the prize to the standing of the account', () => {
    const top = getTopOf(trades)
    const full = getTrophyClaimPrize(trades, top, [], account('free'))
    expect(full.mana).toBe(50 + 100 + 150 + 250 + 350 + 500 + 1_000)
    expect(full.freezes).toBe(3)
    expect(full.membership).toHaveLength(8)
    // Members get no more than everyone else.
    for (const tier of ['basic', 'plus', 'premium'] as const) {
      expect(getTrophyClaimPrize(trades, top, [], account(tier))).toEqual(full)
    }
    // Bonus-blocked or flagged: nothing yet; the prize waits (Tod, 29 Nov).
    for (const tier of ['reduced', 'restricted'] as const)
      expect(getTrophyClaimPrize(trades, top, [], account(tier))).toEqual(
        EMPTY_PRIZE_TOTAL
      )
  })

  it.each(['restricted', 'reduced'] as const)(
    'only marks unpaid prizes paused for %s standing',
    (tier) => {
      const owner = account(tier, true)
      const starter = getTrophyDefinition('starter-trades')!
      // Mana only, membership only and a freeze only.
      expect(
        isTrophyPrizePaused(starter, starter.milestones[0], [], owner)
      ).toBe(true)
      expect(isTrophyPrizePaused(starter, getTopOf(starter), [], owner)).toBe(
        true
      )
      expect(isTrophyPrizePaused(trades, milestone('rookie'), [], owner)).toBe(
        true
      )
      // An unpaid lower step doesn't make the paid milestone itself paused.
      expect(
        isTrophyPrizePaused(
          trades,
          milestone('regular'),
          [claim(trades.id, 'regular')],
          owner
        )
      ).toBe(false)
    }
  )

  it('skips prizes that would still be empty at full standing', () => {
    const owner = account('restricted')
    const charity = getTrophyDefinition('charity-donated')!
    expect(isTrophyPrizePaused(charity, getTopOf(charity), [], owner)).toBe(
      false
    )
    const age = getTrophyDefinition('account-age')!
    const [newcomer, settling] = age.milestones
    expect(isTrophyPrizePaused(age, newcomer, [], owner)).toBe(false)
    expect(
      isTrophyPrizePaused(age, settling, [], {
        ...owner,
        noPrize: [claim(age.id, settling.id)],
      })
    ).toBe(false)
    expect(
      isTrophyPrizePaused(trades, milestone('rookie'), [], {
        ...owner,
        freezeRoom: 0,
      })
    ).toBe(false)
  })

  it('never marks prizes paused for full standing or visitors', () => {
    expect(
      isTrophyPrizePaused(trades, milestone('rookie'), [], account('free'))
    ).toBe(false)
    expect(
      isTrophyPrizePaused(trades, milestone('rookie'), [], undefined)
    ).toBe(false)
  })

  it('leaves out milestones that would pay the account nothing, so they stay unpaid', () => {
    // A bonus-blocked or flagged account collects nothing, so every
    // milestone stays unpaid until its standing clears.
    const streak = getTrophyDefinition('prediction-streak')!
    const ids = (tier: 'free' | 'reduced' | 'restricted') =>
      getMilestonePrizesFor(streak, streak.milestones, account(tier)).map(
        (p) => p.milestone.id
      )
    expect(ids('free')).toEqual(streak.milestones.map((m) => m.id))
    expect(ids('reduced')).toEqual([])
    expect(ids('restricted')).toEqual([])
    // In the Groove pays Pro days only.
    const starter = getTrophyDefinition('starter-trades')!
    const groove = starter.milestones.filter((m) => m.id === 'in-the-groove')
    expect(groove).toHaveLength(1)
    expect(
      getMilestonePrizesFor(starter, groove, account('reduced', true))
    ).toEqual([])
    expect(
      getMilestonePrizesFor(starter, groove, account('free', true))
    ).toEqual([
      {
        milestone: groove[0],
        base: { mana: 0, freezes: 0, membership: [{ tier: 'plus', days: 3 }] },
        prize: { mana: 0, freezes: 0, membership: [{ tier: 'plus', days: 3 }] },
      },
    ])
  })

  it('pays Newcomer as mana to a new account and nothing to the rest', () => {
    const age = getTrophyDefinition('account-age')!
    const newcomer = age.milestones[0]
    expect(newcomer.id).toBe('newcomer')
    expect(
      getTrophyClaimPrize(age, newcomer, [], account('free', true))
    ).toEqual({ mana: 50, freezes: 0, membership: [] })
    expect(
      getTrophyClaimPrize(age, newcomer, [], account('free', false))
    ).toEqual({ mana: 0, freezes: 0, membership: [] })
  })

  // Tod, 4 Dec: what an older account reached before launch pays nothing;
  // what it reaches after pays as usual.
  it('pays nothing for milestones on the no-prize list, even through a higher claim', () => {
    const age = getTrophyDefinition('account-age')!
    const [newcomer, settling, committed] = age.milestones
    const old = (noPrize: TrophyMilestoneRef[]): TrophyPrizeAccount => ({
      ...account('free', false),
      noPrize,
      freezeRoom: 1,
    })
    const ref = (m: TrophyMilestone) => ({
      trophyId: age.id,
      milestoneId: m.id,
    })
    const own = (m: TrophyMilestone) =>
      totalPrizes([getMilestonePrize(age.id, m, { isStarterAccount: false })])
    expect(own(settling).freezes).toBe(1)
    // Settling In falls after launch: it pays, Newcomer doesn't.
    expect(
      getTrophyClaimPrize(age, settling, [], old([ref(newcomer)]))
    ).toEqual(own(settling))
    // Both before launch: nothing, and the one freeze of room goes to
    // Committed.
    const held = old([ref(newcomer), ref(settling)])
    expect(getTrophyClaimPrize(age, settling, [], held)).toEqual(
      EMPTY_PRIZE_TOTAL
    )
    expect(
      getMilestonePrizesFor(age, [newcomer, settling, committed], held).map(
        (p) => [p.milestone.id, p.prize.freezes]
      )
    ).toEqual([['committed', 1]])
    // Another trophy's entries change nothing here.
    expect(
      getTrophyClaimPrize(
        trades,
        milestone('rookie'),
        [],
        old([{ trophyId: trades.id, milestoneId: 'not-rookie' }])
      )
    ).toEqual(getTrophyClaimPrize(trades, milestone('rookie'), [], old([])))
  })

  it('collects exactly the milestones a Net Worth claim records', () => {
    const toClaim = getMilestonesToClaim(netWorth, 'goldfish', 10_000)!
    expect(toClaim.map((m) => m.id)).toEqual([
      'minnow',
      'pufferfish',
      'goldfish',
    ])
    const prize = getTrophyClaimPrize(
      netWorth,
      toClaim[toClaim.length - 1],
      [],
      account('free')
    )
    expect(
      getMilestonePrizesFor(netWorth, toClaim, account('free')).map(
        (p) => p.prize
      )
    ).toEqual([
      { mana: 0, freezes: 1, membership: [] },
      { mana: 0, freezes: 1, membership: [{ tier: 'basic', days: 1 }] },
      { mana: 50, freezes: 0, membership: [{ tier: 'basic', days: 2 }] },
    ])
    expect(prize).toEqual({
      mana: 50,
      freezes: 2,
      membership: [
        { tier: 'basic', days: 1 },
        { tier: 'basic', days: 2 },
      ],
    })
  })

  // The server pays milestone by milestone and the page shows the sum. Both
  // must be the prize table's total, cut once for standing, with no mana
  // lost or made by rounding.
  it('adds up to the prize table for every trophy, account age and standing', () => {
    for (const def of TROPHY_DEFINITIONS) {
      for (const tier of EFFECTIVE_TIER_ORDER) {
        for (const isStarterAccount of [true, false]) {
          const acct = account(tier, isStarterAccount)
          const expected = applyPrizeStanding(
            totalPrizes(
              def.milestones.map((m) =>
                getMilestonePrize(def.id, m, { isStarterAccount })
              )
            ),
            acct.standing
          )
          const prize = getTrophyClaimPrize(def, getTopOf(def), [], acct)
          expect([def.id, tier, prize]).toEqual([def.id, tier, expected])
          expect(Number.isFinite(prize.mana) && prize.mana >= 0).toBe(true)
          expect(Number.isInteger(prize.freezes) && prize.freezes >= 0).toBe(
            true
          )
          // Claiming rung by rung pays the same as claiming the top at once.
          const paid: TrophyClaim[] = []
          let mana = 0
          let freezes = 0
          let days = 0
          for (const m of def.milestones) {
            const step = getTrophyClaimPrize(def, m, paid, acct)
            mana += step.mana
            freezes += step.freezes
            days += step.membership.reduce((sum, p) => sum + p.days, 0)
            paid.push(
              ...def.milestones
                .filter((lower) => lower.threshold <= m.threshold)
                .map((lower) => claim(def.id, lower.id))
            )
          }
          expect(Math.round(mana * 100) / 100).toBe(expected.mana)
          expect(freezes).toBe(expected.freezes)
          expect(days).toBe(
            expected.membership.reduce((sum, p) => sum + p.days, 0)
          )
        }
      }
    }
  })
})

describe('starter stats other people can see', () => {
  it('shows only what the claims reveal without a Member claim', () => {
    expect(PRIVATE_STARTER_STAT_KEYS).toEqual([
      'pushEnabled',
      'questsOpened',
      'loanChestViewed',
      'paidMembership',
    ])
    expect(getPublicStarterStats([], 4)).toEqual({})
    expect(
      getPublicStarterStats([claim('starter-trades', 'first-trade')], 4)
    ).toEqual({ starterTrades: 1 })
  })

  it('hide a private receipt that has no claim', () => {
    const rewarded = [
      { trophyId: 'starter-membership', milestoneId: 'member' },
      { trophyId: 'starter-push', milestoneId: 'stay-in-the-loop' },
      { trophyId: 'starter-trades', milestoneId: 'first-trade' },
      // Left behind by an admin unclaim.
      { trophyId: 'starter-views', milestoneId: 'window-shopper' },
    ]
    expect(getPublicRewarded(rewarded, [])).toEqual([rewarded[2]])
    expect(
      getPublicRewarded(rewarded, [claim('starter-push', 'stay-in-the-loop')])
    ).toEqual([rewarded[1], rewarded[2]])
  })

  it('show the views count only as far as the claims go', () => {
    expect(getPublicStarterStats([]).starterViews).toBeUndefined()
    expect(
      getPublicStarterStats([
        claim('starter-views', 'look-around'),
        claim('starter-views', 'window-shopper'),
      ]).starterViews
    ).toBe(10)
  })

  it('shows the full month count only on a claimed Member trophy', () => {
    const push = claim('starter-push', 'stay-in-the-loop')
    const member = claim('starter-membership', 'member')
    expect(getPublicStarterStats([push], 4)).toEqual({ pushEnabled: 1 })
    expect(getPublicStarterStats([member], 4)).toEqual({ paidMembership: 4 })
    expect(getPublicStarterStats([member], 0)).toEqual({ paidMembership: 0 })
    expect(getPublicStarterStats([member], NaN)).toEqual({})
    expect(getPublicStarterStats([member], Infinity)).toEqual({})
  })

  it('cover every private stat with a trophy, so a claim can show it', () => {
    for (const key of PRIVATE_STARTER_STAT_KEYS) {
      expect(
        TROPHY_DEFINITIONS.filter(
          (d) => isStarterTrophy(d) && d.statKey === key
        )
      ).toHaveLength(1)
    }
  })

  it('names the milestone that replaces the old push bonus', () => {
    const def = getTrophyDefinition(PUSH_BONUS_MILESTONE.trophyId)!
    expect(def.statKey).toBe('pushEnabled')
    expect(def.milestones.map((m) => m.id)).toContain(
      PUSH_BONUS_MILESTONE.milestoneId
    )
  })
})

describe('trophy prize standing', () => {
  const now = Date.UTC(2026, 11, 1)
  const paid = {
    userId: 'u',
    entitlementId: 'supporter-basic',
    grantedTime: now - 1000,
    expiresTime: now + 1000,
    enabled: true,
    autoRenew: false,
  }
  const free = { ...paid, metadata: { membershipGrantId: '7' } }
  const tier = (
    entitlements: (typeof paid)[],
    bonusEligibility: Parameters<
      typeof resolveTrophyPrizeTier
    >[0]['bonusEligibility']
  ) => resolveTrophyPrizeTier({ entitlements, bonusEligibility, now })

  // Tod, 29 Nov: a flag or a bonus block holds trophy prizes whatever the
  // account pays for.
  it('lets no membership, paid or free, outrank a flag or a bonus block', () => {
    for (const held of [[paid], [free], []]) {
      expect(tier(held, 'requires_verification')).toBe('restricted')
      expect(tier(held, 'ineligible')).toBe('reduced')
    }
    for (const t of ['restricted', 'reduced'] as const)
      expect(getTrophyPrizeStanding(t)).toEqual({
        manaMultiplier: 0,
        freezes: false,
        membership: false,
      })
  })

  it('treats every other account as before, with or without a membership', () => {
    for (const eligibility of [
      undefined,
      'verified',
      'grandfathered',
      'eligible',
    ] as const) {
      expect(isPrizeStandingCut(eligibility)).toBe(false)
      expect(tier([], eligibility)).toBe('free')
      expect(tier([free], eligibility)).toBe('basic')
      expect(tier([paid], eligibility)).toBe('basic')
    }
    expect(isPrizeStandingCut('requires_verification')).toBe(true)
    expect(isPrizeStandingCut('ineligible')).toBe(true)
  })

  it('tells paid entitlements from free membership days', () => {
    expect(getPaidEntitlements([paid, free])).toEqual([paid])
    expect(getPaidEntitlements(undefined)).toBeUndefined()
  })
})

describe('membership prize results', () => {
  const part = { tier: 'basic' as const, days: 3, grantedDays: 3 }

  it('say what became of the days in a few words', () => {
    expect(formatMembershipResult({ ...part, outcome: 'started' })).toBe(
      '3 days of Plus: started'
    )
    expect(formatMembershipResult({ ...part, outcome: 'banked' })).toBe(
      '3 days of Plus: saved for later'
    )
    expect(formatMembershipResult({ ...part, outcome: 'applied' })).toBe(
      '3 days of Plus: added to your membership'
    )
    expect(
      formatMembershipResult({ ...part, grantedDays: 0, outcome: 'capped' })
    ).toBe('3 days of Plus: 30-day limit reached')
    expect(
      formatMembershipResult({ ...part, grantedDays: 0, outcome: 'pending' })
    ).toBe('3 days of Plus: on its way')
    expect(formatMembershipResult({ ...part, outcome: 'duplicate' })).toBe(
      '3 days of Plus: already added'
    )
    expect(
      formatMembershipResult({
        tier: 'paid-tier',
        days: 7,
        grantedDays: 0,
        outcome: 'skipped',
      })
    ).toBe("We'll add 7 days to your next membership.")
    // Skipped because the account could no longer be paid.
    expect(
      formatMembershipResult({ ...part, grantedDays: 0, outcome: 'skipped' })
    ).toBe('3 days of Plus: not added')
    expect(
      formatMembershipResult({
        tier: 'plus',
        days: 1,
        grantedDays: 1,
        outcome: 'started',
      })
    ).toBe('1 day of Pro: started')
  })

  it('keeps each paid tier and start slot and omits the superseded date', () => {
    const part = {
      tier: 'basic',
      days: 1,
      grantedDays: 1,
      outcome: 'applied',
    } as const
    const extension = {
      kind: 'extension',
      tier: 'basic',
      durationMs: DAY_MS,
      autoRenew: true,
      renewalDue: false,
    } as const
    const pro = {
      ...extension,
      paidTier: 'plus',
      appliedMs: 4.8 * HOUR_MS,
    } as const
    const premium = {
      ...extension,
      paidTier: 'premium',
      appliedMs: 1.2 * HOUR_MS,
      expiresTime: Date.UTC(2026, 11, 18, 12),
    } as const
    const free = { kind: 'free', tier: 'basic', durationMs: DAY_MS } as const
    const summary = summarizeMembershipResults([
      { ...part, benefit: pro },
      { ...part, benefit: premium },
      { ...part, benefit: pro },
      { ...part, outcome: 'started', benefit: { ...free, startsNow: true } },
      { ...part, outcome: 'started', benefit: { ...free, startsNow: false } },
    ])
    expect(summary.map(formatMembershipResult)).toEqual([
      '1 day of free Plus started.',
      '1 day of free Plus after your current free days.',
      '+9.6 hours to your Pro.',
      '+1.2 hours to your Premium. It now renews Dec 18.',
    ])
    expect(summary.reduce((total, p) => total + p.grantedDays, 0)).toBe(5)
  })

  it('add up parts that share a tier and an outcome, best tier first', () => {
    const results = [
      { tier: 'basic', days: 1, grantedDays: 1, outcome: 'banked' },
      { tier: 'basic', days: 2, grantedDays: 2, outcome: 'banked' },
      { tier: 'basic', days: 7, grantedDays: 0, outcome: 'capped' },
      { tier: 'plus', days: 2, grantedDays: 2, outcome: 'banked' },
      { tier: 'plus', days: 7, grantedDays: 7, outcome: 'started' },
      { tier: 'plus', days: 3, grantedDays: 1.5, outcome: 'banked' },
    ] as const
    const summary = summarizeMembershipResults([...results])
    expect(summary).toEqual([
      { tier: 'plus', days: 7, grantedDays: 7, outcome: 'started' },
      { tier: 'plus', days: 5, grantedDays: 3.5, outcome: 'banked' },
      { tier: 'basic', days: 3, grantedDays: 3, outcome: 'banked' },
      { tier: 'basic', days: 7, grantedDays: 0, outcome: 'capped' },
    ])
    expect(summary.map(formatMembershipResult)).toEqual([
      '7 days of Pro: started',
      '5 days of Pro: saved for later (3.5 days)',
      '3 days of Plus: saved for later',
      '7 days of Plus: 30-day limit reached',
    ])
    expect(summarizeMembershipResults([])).toEqual([])
    // No days are lost or made by adding up.
    expect(summary.reduce((sum, r) => sum + r.days, 0)).toBe(
      results.reduce((sum, r) => sum + r.days, 0)
    )
    expect(
      toPrizeTotal({ mana: 50, freezes: 1, membership: [...results] })
    ).toEqual({
      mana: 50,
      freezes: 1,
      membership: results.map(({ tier, days }) => ({ tier, days })),
    })
  })

  it('say when a grant came out short, rounding down', () => {
    expect(
      formatMembershipResult({ ...part, grantedDays: 1.96, outcome: 'started' })
    ).toBe('3 days of Plus: started (1.9 days)')
    expect(
      formatMembershipResult({ ...part, grantedDays: 1, outcome: 'banked' })
    ).toBe('3 days of Plus: saved for later (1 day)')
    expect(
      formatMembershipResult({ ...part, grantedDays: 0.01, outcome: 'started' })
    ).toBe('3 days of Plus: started (0.2 hours)')
    expect(
      formatMembershipResult({ ...part, grantedDays: NaN, outcome: 'started' })
    ).toBe('3 days of Plus: started')
  })
})

const getTopOf = (def: (typeof TROPHY_DEFINITIONS)[number]) =>
  def.milestones[def.milestones.length - 1]

describe('onboarding milestones', () => {
  const zero = EMPTY_STARTER_STATS
  const all = Object.fromEntries(
    STARTER_STAT_KEYS.map((key) => [key, getStarterStatCap(key)])
  ) as StarterStats
  const newcomer = claim('account-age', 'newcomer')
  const toClaim = (m: (typeof ONBOARDING_MILESTONES)[number]) =>
    claim(m.definition.id, m.milestone.id)

  it('offers Member once even when paid months keep growing', () => {
    const stats = { ...zero, paidMembership: 4 }
    const ready = getClaimableOnboardingMilestones(stats, [newcomer])
    const { newKeys } = selectTrophyUnlockToasts(ready, new Set())
    expect(newKeys).toEqual(['starter-membership/member'])
    const claims = [newcomer, claim('starter-membership', 'member')]
    expect(getClaimableOnboardingMilestones(stats, claims)).toEqual([])
    expect(getClaimableMilestones({ paidMembership: 5 }, claims)).toEqual([])
  })

  it('starts with Newcomer and lists only unclaimed reached milestones in the onboarding order', () => {
    const ids = (stats: StarterStats | null, claims: TrophyClaim[]) =>
      getClaimableOnboardingMilestones(stats, claims).map((m) => m.milestone.id)
    expect(ids(null, [])).toEqual([])
    expect(ids(zero, [])).toEqual(['newcomer'])
    const stats = {
      ...zero,
      starterTrades: 3,
      starterMarkets: 3,
      starterDays: 2,
    }
    expect(ids(stats, [])).toEqual([
      'newcomer',
      'first-trade',
      'hat-trick',
      'curious',
      'back-again',
    ])
    expect(
      ids(stats, [newcomer, claim('starter-trades', 'first-trade')])
    ).toEqual(['hat-trick', 'curious', 'back-again'])
    const order = ONBOARDING_ORDER.map(([, milestoneId]) => milestoneId)
    expect(ids(all, [])).toEqual(order)
    expect(ids(all, ONBOARDING_MILESTONES.slice(0, 15).map(toClaim))).toEqual(
      order.slice(15)
    )
  })

  it('lists every starter milestone once, after Newcomer, with the days last', () => {
    const keys = ONBOARDING_ORDER.map(([t, m]) => `${t}/${m}`)
    const starter = TROPHY_DEFINITIONS.filter(isStarterTrophy).flatMap((d) =>
      d.milestones.map((m) => `${d.id}/${m.id}`)
    )
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys[0]).toBe('account-age/newcomer')
    expect(keys.slice(1).sort()).toEqual([...starter].sort())
    expect(ONBOARDING_MILESTONES.map((m) => m.milestone.id)).toEqual(
      ONBOARDING_ORDER.map(([, m]) => m)
    )
    const days = keys.filter((k) => k.startsWith('starter-days/'))
    expect(keys.slice(-days.length)).toEqual(days)
  })

  it('keeps quests early and hides the penultimate lesson until the chest appears', () => {
    const { loanChestViewed: _, ...young } = zero
    const cards = (stats: StarterStats) =>
      getTrophyDefinitionsFor(true, true, { starter: stats })
        .filter(isStarterTrophy)
        .map((d) => d.id)
    expect(cards(young)[2]).toBe('starter-quests')
    expect(cards(young)).not.toContain('starter-loan-chest')
    expect(cards(zero).slice(-2)).toEqual([
      'starter-loan-chest',
      'starter-days',
    ])
    expect(
      getRemainingOnboardingMilestones(young, []).some(
        (r) => r.definition.id === 'starter-loan-chest'
      )
    ).toBe(false)
    expect(
      getNextOnboardingMilestone({ ...all, loanChestViewed: 0 }, [])?.milestone
        .id
    ).toBe('loan-chest')
    expect(
      getPublicStarterStats([claim('starter-quests', 'open-quests')])
    ).toEqual({ questsOpened: 1 })
  })

  it('suggests the next milestone in the set order, not the closest one', () => {
    const next = (stats: StarterStats, claims: TrophyClaim[] = []) =>
      getNextOnboardingMilestone(stats, claims)?.milestone.id
    expect(next(zero, [newcomer])).toBe('first-trade')
    const traded = { ...zero, starterTrades: 1 }
    expect(next(traded)).toBe('look-around')
    // One day short of Back Again, but days come last.
    expect(next({ ...traded, starterDays: 1, starterMarkets: 2 })).toBe(
      'look-around'
    )
    const browsing = { ...traded, starterViews: 3 }
    expect(next(browsing)).toBe('open-quests')
    const looked = { ...browsing, questsOpened: 1 }
    expect(next(looked)).toBe('pick-your-topics')
    expect(next({ ...looked, topicsFollowed: 3 })).toBe('first-sale')
    expect(next({ ...looked, topicsFollowed: 3, starterSells: 1 })).toBe(
      'limit-order'
    )
    expect(
      next({
        ...looked,
        topicsFollowed: 3,
        starterSells: 1,
        starterLimitOrders: 1,
      })
    ).toBe('window-shopper')
    expect(next({ ...all, starterDays: 1 })).toBe('back-again')
    // An API from before Markets Viewed sends no views count: skip it.
    const {
      starterViews: _,
      questsOpened: _quests,
      loanChestViewed: _loan,
      ...before
    } = traded
    expect(next(before as StarterStats)).toBe('pick-your-topics')
  })

  it('skips earned milestones even after a stat drops, and finishes when all are reached', () => {
    const claims = ONBOARDING_MILESTONES.map(toClaim)
    expect(getClaimableOnboardingMilestones(all, claims)).toEqual([])
    expect(getNextOnboardingMilestone(zero, claims)).toBeNull()
    expect(getNextOnboardingMilestone(all, [])).toBeNull()
    expect(getNextOnboardingMilestone(null, [])).toBeNull()
  })

  it('lists what is left to do, one milestone per trophy, for skipping', () => {
    const left = (stats: StarterStats, claims: TrophyClaim[] = []) =>
      getRemainingOnboardingMilestones(stats, claims).map(
        (r) => `${r.definition.id}/${r.milestone.id}`
      )
    const fresh = left(zero, [newcomer])
    expect(fresh[0]).toBe('starter-trades/first-trade')
    expect(fresh).toContain('starter-push/stay-in-the-loop')
    expect(fresh.at(-1)).toBe('starter-days/back-again')
    const trophyIds = fresh.map((k) => k.split('/')[0])
    expect(new Set(trophyIds).size).toBe(trophyIds.length)
    expect(trophyIds.sort()).toEqual(
      TROPHY_DEFINITIONS.filter(isStarterTrophy)
        .map((d) => d.id)
        .sort()
    )
    // A trophy moves on to its next milestone, in place.
    const traded = left({ ...zero, starterTrades: 1 }, [newcomer])
    expect(traded[0]).toBe('starter-views/look-around')
    expect(traded).toContain('starter-trades/hat-trick')
    expect(
      getNextOnboardingMilestone({ ...zero, starterTrades: 1 }, [newcomer])
        ?.milestone.id
    ).toBe('look-around')
    expect(getRemainingOnboardingMilestones(all, [])).toEqual([])
    expect(getRemainingOnboardingMilestones(null, [])).toEqual([])
  })

  it('every trophy that can still be earned says where to go', () => {
    for (const d of TROPHY_DEFINITIONS) {
      if (d.retired || d.id === 'account-age') continue
      expect(d.link?.href).toMatch(/^\//)
    }
  })

  it('hides Legacy Charity from accounts that never donated', () => {
    const legacy = getTrophyDefinition('charity-donated')!
    expect(legacy.retired).toBe(true)
    const shown = (stats: Record<string, number>, claims: TrophyClaim[] = []) =>
      withoutUnstartedRetired(TROPHY_DEFINITIONS, stats, claims).some(
        (d) => d.id === legacy.id
      )
    expect(shown({})).toBe(false)
    expect(shown({ charityDonatedMana: 0 })).toBe(false)
    expect(shown({ charityDonatedMana: NaN })).toBe(false)
    expect(shown({ charityDonatedMana: 5 })).toBe(true)
    expect(shown({}, [claim('charity-donated', 'donor')])).toBe(true)
    expect(withoutUnstartedRetired(TROPHY_DEFINITIONS, {}, []).length).toBe(
      TROPHY_DEFINITIONS.length - 1
    )
  })

  it('tells the account what to do for the next milestone of every starter stat', () => {
    const hint = (trophyId: string, milestoneId: string, value: number) => {
      const definition = getTrophyDefinition(trophyId)!
      const milestone = definition.milestones.find((m) => m.id === milestoneId)!
      return getStarterMilestoneHint({ definition, milestone, value })
    }
    const min = `${formatMoney(10)} or more`
    const market = { cta: 'Find a market', href: '/home' }
    expect(hint('starter-trades', 'first-trade', 0)).toEqual({
      ...market,
      text: `Make a trade of ${min}`,
    })
    expect(hint('starter-trades', 'high-five', 3).text).toBe(
      `Make 2 more trades of ${min}, one per market per day`
    )
    expect(hint('starter-trades', 'high-five', 4).text).toBe(
      `Make 1 more trade of ${min}, one per market per day`
    )
    expect(hint('starter-markets', 'cartographer', 25).text).toBe(
      `Trade ${min} in 25 more markets`
    )
    expect(hint('starter-markets', 'curious', 2).text).toBe(
      `Trade ${min} in one more market`
    )
    expect(hint('starter-days', 'ten-days', 7).text).toBe(
      `Trade ${min} on 3 more days`
    )
    expect(hint('starter-days', 'back-again', 1).text).toBe(
      `Trade ${min} on another day`
    )
    expect(hint('starter-views', 'look-around', 0)).toEqual({
      ...market,
      text: 'Open 3 more markets',
    })
    expect(hint('starter-views', 'window-shopper', 9).text).toBe(
      'Open one more market'
    )
    expect(hint('starter-wins', 'called-it', 0)).toEqual({
      ...market,
      text: 'Make a profit on a market that resolves',
    })
    expect(hint('starter-wins', 'hot-hand', 1).text).toBe(
      'Make a profit on 2 more markets that resolve'
    )
    expect(hint('starter-sells', 'first-sale', 0)).toEqual({
      cta: 'See your trades',
      href: '/me?tab=trades',
      text: `Sell ${min} of a position`,
    })
    expect(hint('starter-limit-orders', 'limit-order', 0)).toEqual({
      ...market,
      text: 'Place a limit order that fills',
    })
    expect(hint('starter-topics', 'pick-your-topics', 0)).toEqual({
      cta: 'Follow topics',
      href: '/browse',
      text: 'Follow 3 more topics',
    })
    expect(hint('starter-topics', 'pick-your-topics', 2).text).toBe(
      'Follow one more topic'
    )
    expect(hint('starter-push', 'stay-in-the-loop', 0)).toEqual({
      cta: 'Turn on notifications',
      href: '/notifications?tab=settings',
      text: 'Turn on push notifications in the app',
    })
    expect(hint('starter-questions', 'first-question', 0)).toEqual({
      cta: 'Ask a question',
      href: '/create',
      text: 'Ask a public question that gets 5 traders',
    })
    expect(hint('starter-referrals', 'bring-a-friend', 0)).toEqual({
      cta: 'Get your invite link',
      href: '/referrals',
      text: 'Invite a friend who signs up',
    })
    expect(hint('starter-membership', 'member', 0)).toEqual({
      cta: 'See memberships',
      href: '/membership',
      text: 'Become a member',
    })
    // A stat that isn't finite still asks for one more.
    expect(hint('starter-days', 'back-again', NaN).text).toBe(
      `Trade ${min} on another day`
    )
  })

  it('has a hint of its own for every starter stat', () => {
    const texts = TROPHY_DEFINITIONS.filter(isStarterTrophy).map(
      (definition) =>
        getStarterMilestoneHint({
          definition,
          milestone: definition.milestones[0],
          value: 0,
        }).text
    )
    expect(new Set(texts).size).toBe(STARTER_STAT_KEYS.length)
  })
})

// Tod, 4 Dec: an account from before Getting Started holds the Account Age
// milestones it reached before launch. Its Getting Started steps done by then
// are recorded by the launch backfill instead.
describe('automatic claims', () => {
  const start = Date.UTC(2026, 10, 1)
  const ids = (claims: TrophyClaim[]) =>
    claims.map((c) => `${c.trophyId}/${c.milestoneId}`)

  it('gives accounts created at or after launch nothing', () => {
    expect(getAutomaticClaims(start, start + 400 * DAY_MS, start)).toEqual([])
    expect(
      getAutomaticClaims(start + DAY_MS, start + 400 * DAY_MS, start)
    ).toEqual([])
  })

  it('gives no Getting Started milestones', () => {
    const claims = getAutomaticClaims(start - DAY_MS, start + DAY_MS, start)
    expect(claims.length).toBeGreaterThan(0)
    expect(claims.every((c) => c.trophyId === 'account-age')).toBe(true)
  })

  it('stops at launch: later anniversaries are claimed and paid as usual', () => {
    const created = Date.UTC(2026, 8, 15)
    expect(
      ids(getAutomaticClaims(created, start + 800 * DAY_MS, start))
    ).toEqual(['account-age/newcomer', 'account-age/settling-in'])
    // An anniversary at the launch instant is after launch.
    expect(
      ids(getAutomaticClaims(Date.UTC(2026, 9, 1), start + DAY_MS, start))
    ).toEqual(['account-age/newcomer'])
  })

  it('gives Account Age milestones on their UTC anniversaries', () => {
    const created = Date.UTC(2025, 0, 31, 10, 30)
    const now = Date.UTC(2026, 6, 31, 10, 30)
    const age = getAutomaticClaims(created, now, start).filter(
      (c) => c.trophyId === 'account-age'
    )
    expect(age.map((c) => [c.milestoneId, c.claimedTime])).toEqual([
      ['newcomer', created],
      ['settling-in', Date.UTC(2025, 1, 28, 10, 30)],
      ['committed', Date.UTC(2025, 3, 30, 10, 30)],
      ['half-year', Date.UTC(2025, 6, 31, 10, 30)],
      ['established', Date.UTC(2026, 0, 31, 10, 30)],
      // Reached exactly now.
      ['seasoned', now],
    ])
    expect(
      getAutomaticClaims(created, now - 1, start).some(
        (c) => c.milestoneId === 'seasoned'
      )
    ).toBe(false)
  })

  it('treats every account as older while the launch time is unset', () => {
    const created = Date.UTC(2026, 11, 1)
    expect(
      ids(getAutomaticClaims(created, Date.UTC(2026, 11, 2), null))
    ).toEqual(['account-age/newcomer'])
    expect(
      ids(getAutomaticClaims(created, Date.UTC(2027, 0, 2), null))
    ).toEqual(['account-age/newcomer', 'account-age/settling-in'])
  })

  it('gives nothing for a bad time', () => {
    expect(getAutomaticClaims(NaN, start, start)).toEqual([])
    expect(getAutomaticClaims(start - DAY_MS, NaN, start)).toEqual([])
    expect(getNoPrizeMilestones(NaN, start)).toEqual([])
  })

  // A claim can cross an anniversary between its reads, so what pays can't
  // depend on the time of the claim.
  it('lists the anniversaries before launch as paying nothing, reached yet or not', () => {
    const refIds = (refs: TrophyMilestoneRef[]) =>
      refs.map((r) => `${r.trophyId}/${r.milestoneId}`)
    const age = getTrophyDefinition('account-age')!
    const created = Date.UTC(2026, 8, 15)
    expect(refIds(getNoPrizeMilestones(created, start))).toEqual([
      'account-age/newcomer',
      'account-age/settling-in',
    ])
    // Before Settling In is reached, it is already on the list.
    expect(ids(getAutomaticClaims(created, created + DAY_MS, start))).toEqual([
      'account-age/newcomer',
    ])
    // No launch time: every anniversary, even years ahead.
    expect(refIds(getNoPrizeMilestones(created, null))).toEqual(
      age.milestones.map((m) => `account-age/${m.id}`)
    )
    expect(getNoPrizeMilestones(start, start)).toEqual([])
  })

  it('merges with stored claims, keeping the stored one, oldest first', () => {
    const stored: TrophyClaim[] = [
      { trophyId: 'account-age', milestoneId: 'newcomer', claimedTime: 500 },
      { trophyId: 'total-trades', milestoneId: 'rookie', claimedTime: 100 },
    ]
    const automatic: TrophyClaim[] = [
      { trophyId: 'account-age', milestoneId: 'newcomer', claimedTime: 1 },
      { trophyId: 'account-age', milestoneId: 'settling-in', claimedTime: 200 },
    ]
    expect(mergeTrophyClaims(stored, automatic)).toEqual([
      { trophyId: 'total-trades', milestoneId: 'rookie', claimedTime: 100 },
      { trophyId: 'account-age', milestoneId: 'settling-in', claimedTime: 200 },
      { trophyId: 'account-age', milestoneId: 'newcomer', claimedTime: 500 },
    ])
    expect(mergeTrophyClaims([], [])).toEqual([])
  })
})
