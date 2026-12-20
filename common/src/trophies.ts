// Trophies: named milestones on a user's long-running stats (net worth, trades,
// streaks, markets created...). Users claim a milestone once they reach it,
// and can pin trophies to their profile. Claims last. Net Worth badges track the latest snapshot.
//
// The stats come from `get-user-achievements`, apart from the "Getting
// started" trophies, whose stats `get-user-trophies` counts live. Claims live
// in `user_trophy_milestones`, one row per claimed milestone. The server is
// the authority on what can be claimed (claim-trophy recomputes the stat); the
// helpers here are shared so the web shows the same answer.
//
// For older accounts the launch backfill records zero prizes for milestones
// already reached on PRELAUNCH_HELD_LADDER_IDS and Getting Started (except
// ALWAYS_EARNABLE_STARTER_TROPHY_IDS). Account Age milestones reached before
// launch are held automatically for no prize (getAutomaticClaims). Later
// milestones on all of these ladders pay their usual prizes.

import { groupBy, sortBy, sumBy, uniqBy } from 'lodash'
import {
  STARTER_TROPHIES_START_TIME,
  starterTrophiesLaunched,
} from './trophy-launch'
import { UserEntitlement } from 'common/shop/types'
import {
  EffectiveTier,
  getEffectiveBonusMultiplier,
  resolveEffectiveTier,
} from 'common/supporter-config'
import {
  MembershipPrizeAccount,
  MembershipPrizePreview,
  membershipPrizeText,
  membershipBenefitKey,
  addMembershipBenefits,
} from 'common/membership-prize'
import {
  formatMembershipDays,
  MAX_FREE_MEMBERSHIP_HELD_MS,
} from 'common/membership-grants'
import {
  PrizeStanding,
  TrophyMembershipPrize,
  TrophyPrizeTotal,
  addPrizeTotals,
  applyPrizeStanding,
  formatPrizeParts,
  getMilestonePrize,
  getPrizeStanding,
  isEmptyPrizeTotal,
  totalPrizes,
} from 'common/trophy-prizes'
import { DAY_MS } from 'common/util/time'
import { formatMoney } from 'common/util/format'

// Best first.
export const TROPHY_TIER_ORDER = [
  'prismatic',
  'gold',
  'orange',
  'crimson',
  'pink',
  'purple',
  'indigo',
  'blue',
  'teal',
  'green',
] as const
export type TrophyTier = (typeof TROPHY_TIER_ORDER)[number]

export type TrophyMilestone = {
  // Stored in user_trophy_milestones.milestone_id. Never change an id once
  // shipped. Rename `name` instead. Use lower-case letters, digits and hyphens.
  id: string
  name: string
  emoji: string
  threshold: number
  tier: TrophyTier
}

export type TrophyCategory =
  | 'starter'
  | 'trading'
  | 'creating'
  | 'social'
  | 'prestige'

export const CATEGORY_LABELS: Record<TrophyCategory, string> = {
  starter: 'Getting started',
  trading: 'Trading',
  creating: 'Creating',
  social: 'Social',
  prestige: 'Prestige',
}

export const CATEGORY_ORDER: TrophyCategory[] = [
  'starter',
  'trading',
  'creating',
  'social',
  'prestige',
]

// Getting Started stats for the owner (see getStarterStats in backend/shared).
//
// From the account's first bets, not via the API and in mana markets.
// Redemptions are not bets, automatic ones included. The unit is a
// market-day: a market and Pacific day.
// - starterTrades: market-days whose buys add up to M10 or more, so buying
//   and selling the same market again the same day does not count again
// - starterMarkets: distinct markets among them
// - starterDays: distinct days among them
// - starterSells: market-days whose sells add up to M10 or more
// - starterLimitOrders: limit orders that have filled, any amount. Unfilled
//   orders don't count (Tod, 29 Nov), nor quick orders that expire at once
//   (slippage protection)
// At 500 counted trades and 10 days old, we stop reading bets. All five
// stats report their top milestone for claims and show no count (Tod, 19 Dec).
export const STARTER_TRADE_STAT_KEYS = [
  'starterTrades',
  'starterMarkets',
  'starterDays',
  'starterSells',
  'starterLimitOrders',
] as const

// From the account, counted up to the top milestone except for paid months:
// - starterViews: markets whose page it has opened (user_contract_views),
//   including those opened before signup. Easy to farm, and meant to be: it
//   pays a little mana for looking around (Tod, 1 Dec)
// - starterWins: resolved mana markets, not cancelled and not its own, where
//   it made a profit (the Profitable Markets rule)
// - topicsFollowed: topics followed
// - pushEnabled: 1 once push notifications are on
// - starterPopularMarkets: its public markets with
//   STARTER_QUESTION_MIN_TRADERS traders or more
// - starterReferrals: people who signed up with its referral since launch
// - questsOpened: opened a loaded Quests panel
// - loanChestViewed: reviewed the chest after it appears on Home
// - paidMembership: paid time in 30-day months, rounded once, at least 1
//   for any paid period. Free grants never count.
export const STARTER_STAT_KEYS = [
  ...STARTER_TRADE_STAT_KEYS,
  'starterViews',
  'starterWins',
  'topicsFollowed',
  'pushEnabled',
  'starterPopularMarkets',
  'starterReferrals',
  'questsOpened',
  'loanChestViewed',
  'paidMembership',
] as const
export type StarterStatKey = (typeof STARTER_STAT_KEYS)[number]
// The server omits the chest while Home still hides it.
export type StarterStats = Record<
  Exclude<StarterStatKey, 'loanChestViewed'>,
  number
> & {
  loanChestViewed?: number
}
export const EMPTY_STARTER_STATS: StarterStats = {
  starterTrades: 0,
  starterMarkets: 0,
  starterDays: 0,
  starterSells: 0,
  starterLimitOrders: 0,
  starterViews: 0,
  starterWins: 0,
  topicsFollowed: 0,
  pushEnabled: 0,
  starterPopularMarkets: 0,
  starterReferrals: 0,
  questsOpened: 0,
  loanChestViewed: 0,
  paidMembership: 0,
}
// These milestones must be claimed by the owner before they become public.
export const PRIVATE_STARTER_STAT_KEYS: readonly StarterStatKey[] = [
  'pushEnabled',
  'questsOpened',
  'loanChestViewed',
  'paidMembership',
]
// Market views are private too. The backfill and public receipts must not
// reveal any of these milestones before the owner claims them.
export const HIDDEN_STARTER_STAT_KEYS: readonly StarterStatKey[] = [
  ...PRIVATE_STARTER_STAT_KEYS,
  'starterViews',
]
export const STARTER_MIN_TRADE_AMOUNT = 10
export const STARTER_QUESTION_MIN_TRADERS = 5

// Tod, 14 Dec: anyone can earn these, whatever they did before launch.
export const ALWAYS_EARNABLE_STARTER_TROPHY_IDS: readonly string[] = [
  // No prizes or automatic public claims for private lessons.
  'starter-quests',
  'starter-loan-chest',
  'starter-membership',
  // A live backfill can already see friends who joined after launch.
  'starter-referrals',
]

// The old streak bonuses and league prizes already rewarded this progress.
export const PRELAUNCH_HELD_LADDER_IDS: readonly string[] = [
  'prediction-streak',
  'leagues',
  'best-season',
]

export { STARTER_TROPHIES_START_TIME, starterTrophiesLaunched }

export const MARKET_CREATED_MIN_TRADERS = 10
export const REFERRAL_MIN_TRADES = 10
export const NET_WORTH_RANK_ACTIVE_DAYS = 90
export const NET_WORTH_SNAPSHOT_MAX_AGE_HOURS = 72

// Live achievement fields and starter stats used by the trophy ladders.
export const TROPHY_STAT_KEYS = [
  ...STARTER_STAT_KEYS,
  'netWorth',
  'peakNetWorth',
  'totalTradesCount',
  'longestBettingStreak',
  'streakFreezesUsed',
  'resolvedProfitableMarkets',
  'marketsCreatedWithTraders',
  'creatorTraders',
  'likedComments',
  'referredTraders',
  'charityDonatedMana',
  'charityGiveawayMana',
  'leagueLevel',
  'bestSeasonEarnings',
  'accountAgeYears',
] as const
export type TrophyStatKey = (typeof TROPHY_STAT_KEYS)[number]
export type TrophyStats = Partial<Record<TrophyStatKey, number>>

export function isStarterTradeStat(
  key: TrophyStatKey
): key is (typeof STARTER_TRADE_STAT_KEYS)[number] {
  return STARTER_TRADE_STAT_KEYS.some((k) => k === key)
}

export type TrophyDefinition = {
  // Stored in user_trophy_milestones.trophy_id. Never change once shipped.
  id: string
  label: string
  // What to do, in a few words. Shown on the card.
  description: string
  // Where to go and what to press, shown when the card is opened.
  howTo?: string
  // Anything else worth knowing, shown when the card is opened.
  about?: string
  // Where to go to work on it: the button in its card and on Next trophy.
  link?: { text: string; href: string }
  // Can't be earned any more: shown only to accounts that have some.
  retired?: boolean
  category: TrophyCategory
  statKey: TrophyStatKey
  unit: string
  formatPrefix?: string // e.g. "$", shown before the value instead of the unit
  milestones: TrophyMilestone[] // ascending thresholds
  ranked?: boolean // nightly top-25 ranks with Super, Mega and #1 titles
}

// The smallest trade the starter trophies count, as the cards say it.
const MIN_TRADE = formatMoney(STARTER_MIN_TRADE_AMOUNT)

// Where to go to work on a trophy: the button on its card and on Next trophy.
export const FIND_MARKET = { text: 'Find a market', href: '/home' }
const ASK_A_QUESTION = { text: 'Ask a question', href: '/create' }
const INVITE_LINK = { text: 'Get your invite link', href: '/referrals' }
const SEE_LEAGUES = { text: 'See leagues', href: '/leagues' }

// Compact milestone constructor so each milestone fits on one line. Prizes
// are not set here: see getMilestonePrize in trophy-prizes.ts.
const m = (
  id: string,
  name: string,
  emoji: string,
  threshold: number,
  tier: TrophyTier
): TrophyMilestone => ({ id, name, emoji, threshold, tier })

export const TROPHY_DEFINITIONS: TrophyDefinition[] = [
  // --- Getting started ---
  // Cards show in this order. The "Next trophy" order is ONBOARDING_ORDER.
  {
    id: 'starter-trades',
    label: 'First Trades',
    description: `Bet ${MIN_TRADE} or more on a market`,
    howTo:
      'Open any market from Home or Browse, pick an answer, enter an amount and place your bet.',
    about: 'Each market counts once a day.',
    link: FIND_MARKET,
    category: 'starter',
    statKey: 'starterTrades',
    unit: 'trades',
    milestones: [
      m('first-trade', 'First Trade', '\u{1F423}', 1, 'green'),
      m('hat-trick', 'Hat Trick', '\u{1F3A9}', 3, 'green'),
      m('high-five', 'High Five', '\u{1F64C}', 5, 'teal'),
      m('getting-going', 'Getting Going', '\u{1F6B2}', 10, 'blue'),
      m('in-the-groove', 'In the Groove', '\u{1F3B6}', 25, 'purple'),
    ],
  },
  {
    id: 'starter-views',
    label: 'Markets Viewed',
    description: 'Open markets and have a look',
    howTo: 'Open markets from Home, Browse or search. Each market counts once.',
    link: FIND_MARKET,
    category: 'starter',
    statKey: 'starterViews',
    unit: 'markets',
    milestones: [
      m('look-around', 'Look Around', '\u{1F440}', 3, 'green'),
      m('window-shopper', 'Window Shopper', '\u{1F6CD}', 10, 'teal'),
      m('sightseer', 'Sightseer', '\u{1F52D}', 25, 'blue'),
      m('well-read', 'Well Read', '\u{1F4DA}', 50, 'indigo'),
    ],
  },
  {
    id: 'starter-quests',
    label: 'Open Your Quests',
    description: 'Find daily and weekly ways to earn mana',
    howTo:
      'Tap Streak on Home to see your quests. When your streak is frozen, the button says Frozen.',
    link: { text: 'Open quests', href: '/' },
    category: 'starter',
    statKey: 'questsOpened',
    unit: 'lesson',
    milestones: [m('open-quests', 'Open Your Quests', '📋', 1, 'green')],
  },
  {
    id: 'starter-topics',
    label: 'Topics',
    description: 'Follow topics you like',
    howTo:
      'Every market lists its topics. Tap one to open its page and press Follow, or search for a topic by name. On your Trophies tab, Follow topics lets you do it in one place.',
    link: { text: 'Follow topics', href: '/browse' },
    category: 'starter',
    statKey: 'topicsFollowed',
    unit: 'topics',
    milestones: [
      m('pick-your-topics', 'Pick Your Topics', '\u{1F9E9}', 3, 'green'),
    ],
  },
  {
    id: 'starter-sells',
    label: 'First Sale',
    description: `Sell ${MIN_TRADE} or more of your shares`,
    howTo: "Open a market you've bet on, find your position and press Sell.",
    link: { text: 'See your trades', href: '/me?tab=trades' },
    category: 'starter',
    statKey: 'starterSells',
    unit: 'sales',
    milestones: [m('first-sale', 'First Sale', '\u{1F4B0}', 1, 'teal')],
  },
  {
    id: 'starter-limit-orders',
    label: 'Limit Order',
    description: 'Place a limit order that gets filled',
    howTo:
      'When you bet on a market, switch the bet panel from Quick to Limit, then pick your odds and amount.',
    about:
      "A limit order waits until the market reaches the odds you picked. Orders that never fill don't count.",
    link: FIND_MARKET,
    category: 'starter',
    statKey: 'starterLimitOrders',
    unit: 'limit orders',
    milestones: [m('limit-order', 'Limit Order', '\u{1F3A3}', 1, 'blue')],
  },
  {
    id: 'starter-markets',
    label: 'Markets Explored',
    description: `Bet ${MIN_TRADE} or more on different markets`,
    howTo: 'Each market you bet on counts once. Home and Browse have plenty.',
    link: FIND_MARKET,
    category: 'starter',
    statKey: 'starterMarkets',
    unit: 'markets',
    milestones: [
      m('curious', 'Curious', '\u{1F9ED}', 3, 'green'),
      m('explorer', 'Explorer', '\u{1F5FA}', 10, 'blue'),
      m('globetrotter', 'Globetrotter', '\u{1F30E}', 25, 'indigo'),
      m('cartographer', 'Cartographer', '\u{1F310}', 50, 'purple'),
    ],
  },
  {
    id: 'starter-wins',
    label: 'Wins',
    description: 'Make a profit on a market when it resolves',
    howTo:
      'Bet on markets you think you can call. When one resolves and your bet made money, it counts. Markets closing soon get you there fastest.',
    about: "Markets you made, and cancelled markets, don't count.",
    link: FIND_MARKET,
    category: 'starter',
    statKey: 'starterWins',
    unit: 'wins',
    milestones: [
      m('called-it', 'Called It', '\u{2705}', 1, 'blue'),
      m('hot-hand', 'Hot Hand', '\u{1F3C0}', 3, 'purple'),
    ],
  },
  {
    id: 'starter-push',
    label: 'Stay in the Loop',
    description: 'Turn on notifications in the Manifold app',
    howTo:
      "Get the Manifold app for iPhone or Android, sign in and allow notifications. If you said no before, turn them on in your phone's settings.",
    link: {
      text: 'Turn on notifications',
      href: '/notifications?tab=settings',
    },
    category: 'starter',
    statKey: 'pushEnabled',
    unit: 'devices',
    milestones: [
      m('stay-in-the-loop', 'Stay in the Loop', '\u{1F514}', 1, 'indigo'),
    ],
  },
  {
    id: 'starter-questions',
    label: 'First Question',
    description: `Ask a public question that ${STARTER_QUESTION_MIN_TRADERS} people bet on`,
    howTo: `Press Create a market, ask your question, then share it. It counts once ${STARTER_QUESTION_MIN_TRADERS} people have bet on it.`,
    link: ASK_A_QUESTION,
    about: "Polls and bounties don't count.",
    category: 'starter',
    statKey: 'starterPopularMarkets',
    unit: 'questions',
    milestones: [
      m('first-question', 'First Question', '\u{2753}', 1, 'purple'),
    ],
  },
  {
    id: 'starter-referrals',
    label: 'Bring a Friend',
    description: 'Invite a friend who signs up',
    howTo:
      'Send a friend your invite link from the Referrals page. It counts when they sign up with it.',
    link: INVITE_LINK,
    category: 'starter',
    statKey: 'starterReferrals',
    unit: 'friends',
    milestones: [m('bring-a-friend', 'Bring a Friend', '\u{1F48C}', 1, 'pink')],
  },
  {
    id: 'starter-membership',
    label: 'Member',
    description: 'Buy a Manifold membership',
    howTo: 'Pick Plus, Pro or Premium on the Membership page.',
    link: { text: 'See memberships', href: '/membership' },
    about:
      "Counts the months you've paid for. Free membership days don't count.",
    category: 'starter',
    statKey: 'paidMembership',
    unit: 'months',
    milestones: [m('member', 'Member', '\u{1F4B3}', 1, 'gold')],
  },
  {
    id: 'starter-loan-chest',
    label: 'Loan Chest',
    description: 'Learn what the chest and gold coins mean',
    howTo: 'Look next to your net worth on Home.',
    link: { text: 'View lesson', href: '/' },
    category: 'starter',
    statKey: 'loanChestViewed',
    unit: 'lesson',
    milestones: [m('loan-chest', 'Loan Chest', '🪙', 1, 'blue')],
  },
  {
    id: 'starter-days',
    label: 'Days Active',
    description: `Bet ${MIN_TRADE} or more on different days`,
    howTo: `Come back on another day and bet ${MIN_TRADE} or more on any market.`,
    link: FIND_MARKET,
    category: 'starter',
    statKey: 'starterDays',
    unit: 'days',
    milestones: [
      m('back-again', 'Back Again', '\u{1F44B}', 2, 'green'),
      m('three-days', 'Three Days', '\u{1F4C5}', 3, 'green'),
      m('five-days', 'Five Days', '\u{1F31E}', 5, 'teal'),
      m('full-week', 'Full Week', '\u{1F5D3}', 7, 'blue'),
      m('ten-days', 'Ten Days', '\u{1F51F}', 10, 'purple'),
    ],
  },

  {
    id: 'net-worth',
    label: 'Net Worth',
    description: 'Your mana plus the value of your bets',
    about:
      'This one can go down. If your net worth drops below a tier, your badge drops too. Your best tier is kept.',
    link: FIND_MARKET,
    category: 'trading',
    statKey: 'netWorth',
    unit: 'mana',
    ranked: true,
    milestones: [
      m('minnow', 'Minnow', '🐟', 2_500, 'green'),
      m('pufferfish', 'Pufferfish', '🐡', 5_000, 'blue'),
      m('goldfish', 'Goldfish', '🐠', 10_000, 'indigo'),
      m('swordfish', 'Swordfish', '🗡', 25_000, 'purple'),
      m('barracuda', 'Barracuda', '🐟', 50_000, 'pink'),
      m('shark', 'Shark', '🦈', 100_000, 'crimson'),
      m('manta-ray', 'Manta Ray', '🌊', 175_000, 'orange'),
      m('orca', 'Orca', '🐬', 250_000, 'gold'),
      m('whale', 'Whale', '🐳', 500_000, 'prismatic'),
    ],
  },
  {
    id: 'total-trades',
    label: 'Trades Placed',
    description: 'Make trades of any size on any market',
    howTo:
      'Every bet counts, whatever the amount, and so does every sale. A limit order counts once, when it first fills.',
    about: "Trades made through the API don't count.",
    link: FIND_MARKET,
    category: 'trading',
    statKey: 'totalTradesCount',
    unit: 'trades',
    milestones: [
      m('rookie', 'Rookie', '🎯', 10, 'green'),
      m('dabbler', 'Dabbler', '📝', 25, 'teal'),
      m('regular', 'Regular', '📊', 100, 'blue'),
      m('enthusiast', 'Enthusiast', '💻', 250, 'indigo'),
      m('hustler', 'Hustler', '💹', 500, 'purple'),
      m('day-trader', 'Day Trader', '🖥', 1_000, 'pink'),
      m('grinder', 'Grinder', '⛏', 2_500, 'crimson'),
      m('workhorse', 'Workhorse', '🐎', 5_000, 'orange'),
      m('machine', 'Situation Monitor', '⚙', 10_000, 'gold'),
      m('terminator', 'Terminator', '🤖', 25_000, 'prismatic'),
    ],
  },
  {
    id: 'prediction-streak',
    label: 'Prediction Streak',
    description: 'Bet every day to build a streak',
    about:
      'This counts your longest streak ever, so you keep it after a streak ends.',
    link: FIND_MARKET,
    category: 'trading',
    statKey: 'longestBettingStreak',
    unit: 'days',
    ranked: true,
    milestones: [
      m('kindling', 'Kindling', '🪵', 3, 'green'),
      m('spark', 'Spark', '✨', 7, 'teal'),
      m('flame', 'Flame', '🕯', 14, 'blue'),
      m('ember', 'Ember', '🔥', 30, 'indigo'),
      m('bonfire', 'Bonfire', '🏕', 60, 'purple'),
      m('blaze', 'Blaze', '💥', 100, 'pink'),
      m('wildfire', 'Wildfire', '🌪', 200, 'crimson'),
      m('inferno', 'Inferno', '🌋', 365, 'orange'),
      m('eternal-flame', 'Eternal Flame', '☀', 730, 'gold'),
      m('phoenix', 'Phoenix', '🐦\u200d🔥', 1_000, 'prismatic'),
    ],
  },
  {
    id: 'streak-saves',
    label: 'Close Call',
    // Counted by reset-betting-streaks from the deploy that added it.
    description: 'A streak freeze saves your streak',
    about:
      'If you miss a day, a streak freeze gets used up and your streak carries on. Get them from trophies or the shop.',
    link: { text: 'Get streak freezes', href: '/shop' },
    category: 'trading',
    statKey: 'streakFreezesUsed',
    unit: 'saves',
    ranked: false,
    milestones: [m('close-call', 'Close Call', '\u{1F9CA}', 1, 'teal')],
  },
  {
    id: 'profitable-markets',
    label: 'Profitable Markets',
    description: 'Make a profit on markets when they resolve',
    about: "Cancelled markets don't count.",
    link: FIND_MARKET,
    category: 'trading',
    statKey: 'resolvedProfitableMarkets',
    unit: 'markets',
    ranked: true,
    milestones: [
      m('lucky', 'Lucky', '🍀', 10, 'green'),
      m('steady', 'Steady', '⚖', 25, 'teal'),
      m('savvy', 'Savvy', '🧠', 50, 'blue'),
      m('shrewd', 'Shrewd', '🦊', 100, 'indigo'),
      m('tactician', 'Tactician', '♞', 250, 'purple'),
      m('sage', 'Sage', '🧙', 400, 'pink'),
      m('seer', 'Seer', '👁', 500, 'crimson'),
      m('sharpe', 'Sharpe', '🗡', 750, 'orange'),
      m('clairvoyant', 'Clairvoyant', '👁', 1_000, 'gold'),
      m('oracle', 'Oracle', '🔮', 2_000, 'prismatic'),
    ],
  },
  {
    id: 'markets-created',
    label: 'Markets Created',
    description: `Make markets that ${MARKET_CREATED_MIN_TRADERS} or more people bet on`,
    about: "Only public markets count. Polls and bounties don't.",
    link: ASK_A_QUESTION,
    category: 'creating',
    statKey: 'marketsCreatedWithTraders',
    unit: 'markets',
    ranked: true,
    milestones: [
      m('apprentice', 'Apprentice', '🧱', 1, 'green'),
      m('tinkerer', 'Tinkerer', '🔧', 2, 'teal'),
      m('journeyman', 'Journeyman', '🔨', 3, 'blue'),
      m('craftsman', 'Craftsman', '🏠', 5, 'indigo'),
      m('builder', 'Builder', '🏡', 10, 'purple'),
      m('architect', 'Architect', '🏢', 25, 'pink'),
      m('engineer', 'Engineer', '🏗', 50, 'crimson'),
      m('city-planner', 'City Planner', '🏙', 100, 'orange'),
      m('visionary', 'Visionary', '🌆', 150, 'gold'),
      m('titan', 'Titan', '🏔', 250, 'prismatic'),
    ],
  },
  {
    id: 'creator-traders',
    label: 'Creator Popularity',
    // creatorTraders adds up each market's unique bettors, so someone who
    // trades on three of your markets counts three times.
    description: 'Get people betting on your markets',
    about: 'Each person counts once on each of your markets.',
    link: ASK_A_QUESTION,
    category: 'creating',
    statKey: 'creatorTraders',
    unit: 'traders',
    ranked: true,
    milestones: [
      m('noticed', 'Noticed', '👀', 10, 'green'),
      m('discovered', 'Discovered', '🔍', 50, 'teal'),
      m('recognized', 'Recognized', '👋', 150, 'blue'),
      m('rising-star', 'Rising Star', '🌠', 300, 'indigo'),
      m('notable', 'Notable', '⭐', 500, 'purple'),
      m('headliner', 'Headliner', '🎭', 1_000, 'pink'),
      m('popular', 'Popular', '📣', 1_500, 'crimson'),
      m('famous', 'Famous', '🌟', 3_000, 'orange'),
      m('celebrity', 'Celebrity', '📸', 6_000, 'gold'),
      m('icon', 'Icon', '🎬', 12_000, 'prismatic'),
    ],
  },
  {
    id: 'liked-comments',
    label: 'Liked Comments',
    description: 'Write comments other people like',
    about: 'Each comment counts once, however many likes it gets.',
    link: FIND_MARKET,
    category: 'social',
    statKey: 'likedComments',
    unit: 'comments',
    ranked: true,
    milestones: [
      m('well-said', 'Well Said', '💬', 1, 'green'),
      m('chatterbox', 'Chatterbox', '🗨', 3, 'teal'),
      m('conversationalist', 'Conversationalist', '💭', 10, 'blue'),
      m('quotable', 'Quotable', '📌', 25, 'indigo'),
      m('debater', 'Debater', '🗣', 50, 'purple'),
      m('columnist', 'Columnist', '📰', 100, 'pink'),
      m('commentator', 'Commentator', '🎙', 150, 'crimson'),
      m('thought-leader', 'Thought Leader', '💡', 250, 'orange'),
      m('influencer', 'Influencer', '💖', 400, 'gold'),
      m('pundit', 'Pundit', '🏛', 1_000, 'prismatic'),
    ],
  },
  {
    id: 'leagues',
    label: 'Leagues',
    description: 'Move up the leagues',
    about:
      'Get into Silver, Gold, Platinum and Diamond. After that, every season you spend in Masters counts.',
    link: SEE_LEAGUES,
    category: 'prestige',
    statKey: 'leagueLevel',
    unit: 'league',
    ranked: true,
    milestones: [
      m('silver-season', 'Silver Season', '🥈', 1, 'green'),
      m('gold-season', 'Gold Season', '🥇', 2, 'teal'),
      m('platinum-season', 'Platinum Season', '💿', 3, 'blue'),
      m('diamond-season', 'Diamond Season', '💎', 4, 'indigo'),
      m('contender', 'Contender', '🥊', 5, 'purple'),
      m('challenger', 'Challenger', '⚔', 6, 'pink'),
      m('champion', 'Champion', '🏆', 7, 'crimson'),
      m('dynasty', 'Dynasty', '🏛', 9, 'orange'),
      m('legend', 'Legend', '🌟', 10, 'gold'),
      m('goat', 'GOAT', '🐐', 12, 'prismatic'),
    ],
  },
  {
    id: 'best-season',
    label: 'Best Season',
    description: 'Earn mana in a single league season',
    // Finished seasons only (Tod, 1 Dec): a running season's earnings move
    // both ways until it ends, so a claim could be for mana gone by then.
    about:
      'Your best finished season counts. The season in progress counts once it ends.',
    link: SEE_LEAGUES,
    category: 'prestige',
    statKey: 'bestSeasonEarnings',
    unit: 'mana',
    ranked: true,
    milestones: [
      m('payday', 'Payday', '💵', 250, 'green'),
      m('solid-season', 'Solid Season', '📈', 500, 'teal'),
      m('good-month', 'Good Month', '🗓', 1_000, 'blue'),
      m('big-month', 'Big Month', '💰', 2_500, 'indigo'),
      m('breakout', 'Breakout', '🚀', 5_000, 'purple'),
      m('top-form', 'Top Form', '🏅', 10_000, 'pink'),
      m('banner-season', 'Banner Season', '🏁', 25_000, 'crimson'),
      m('season-to-remember', 'Season to Remember', '🌟', 50_000, 'orange'),
      m('record-breaker', 'Record Breaker', '📣', 100_000, 'gold'),
      m('all-time-great', 'All-Time Great', '👑', 250_000, 'prismatic'),
    ],
  },
  {
    id: 'referrals',
    label: 'Referrals',
    description: `Invite people who go on to make ${REFERRAL_MIN_TRADES} trades`,
    link: INVITE_LINK,
    category: 'social',
    statKey: 'referredTraders',
    unit: 'referrals',
    ranked: false,
    milestones: [
      m('networker', 'Networker', '🤝', 1, 'green'),
      m('plus-one', 'Plus One', '👥', 2, 'teal'),
      m('connector', 'Connector', '🔗', 3, 'blue'),
      m('recruiter', 'Recruiter', '📋', 5, 'indigo'),
      m('organizer', 'Organizer', '🚩', 7, 'purple'),
      m('evangelist', 'Evangelist', '📡', 10, 'pink'),
      m('promoter', 'Promoter', '🎉', 15, 'crimson'),
      m('talent-scout', 'Talent Scout', '🔭', 25, 'orange'),
      m('movement-builder', 'Movement Builder', '✊', 50, 'gold'),
      m('ambassador', 'Ambassador', '🌍', 100, 'prismatic'),
    ],
  },
  {
    id: 'account-age',
    label: 'Account Age',
    description: "How long you've been on Manifold",
    category: 'prestige',
    statKey: 'accountAgeYears',
    unit: 'years',
    milestones: [
      m('newcomer', 'Newcomer', '🌱', 0, 'green'),
      m('settling-in', 'Settling In', '🌿', 1 / 12, 'teal'),
      m('committed', 'Committed', '🪴', 1 / 4, 'blue'),
      m('half-year', 'Half Year', '🌳', 1 / 2, 'indigo'),
      m('established', 'Established', '🌲', 1, 'purple'),
      m('seasoned', 'Seasoned', '🍂', 3 / 2, 'pink'),
      m('veteran', 'Veteran', '🍁', 2, 'crimson'),
      m('elder', 'Elder', '🌰', 3, 'orange'),
      m('old-guard', 'Old Guard', '🏛', 4, 'gold'),
      m('founding-member', 'Founding Member', '🌌', 5, 'prismatic'),
    ],
  },
  {
    id: 'charity-giveaways',
    label: 'Charity Giveaways',
    description: 'Spend mana on charity giveaway entries',
    link: { text: 'See the giveaway', href: '/charity' },
    category: 'social',
    statKey: 'charityGiveawayMana',
    unit: 'mana',
    ranked: true,
    // Starts at M100 (Tod, 29 Nov). Use sweepstakes wording: "entries".
    // Thresholds can change before launch; after it, a tier claimed under an
    // old threshold still collects its prize. Ids never change once shipped.
    milestones: [
      m('entry-holder', 'Entry Holder', '💌', 100, 'green'),
      m('good-cause', 'Good Cause', '🤲', 250, 'teal'),
      m('giving-back', 'Giving Back', '🎁', 500, 'blue'),
      m('big-heart', 'Big Heart', '🫶', 1_000, 'indigo'),
      m('lifeline', 'Lifeline', '🛟', 2_500, 'purple'),
      m('torchbearer', 'Torchbearer', '🔦', 5_000, 'pink'),
      m('changemaker', 'Changemaker', '🌻', 10_000, 'crimson'),
      m('lighthouse', 'Lighthouse', '🗼', 25_000, 'orange'),
      m('guardian-angel', 'Guardian Angel', '😇', 50_000, 'gold'),
      m('saint', 'Saint', '👼', 100_000, 'prismatic'),
    ],
  },
  {
    id: 'charity-donated',
    label: 'Legacy Charity',
    description: 'Donations from the old Manifold for Charity program',
    about: "That program has ended, so this one can't grow.",
    retired: true,
    category: 'social',
    statKey: 'charityDonatedMana',
    unit: 'donated',
    formatPrefix: '$',
    milestones: [
      m('donor', 'Donor', '💚', 10, 'green'),
      m('supporter', 'Supporter', '💙', 50, 'blue'),
      m('patron', 'Patron', '💜', 100, 'purple'),
      m('philanthropist', 'Philanthropist', '❤', 250, 'crimson'),
      m('humanitarian', 'Humanitarian', '💛', 500, 'gold'),
      m('benefactor', 'Benefactor', '💝', 1_000, 'prismatic'),
    ],
  },
]

const DEFINITIONS_BY_ID = new Map(TROPHY_DEFINITIONS.map((d) => [d.id, d]))

export const RANKED_TROPHY_DEFINITIONS = TROPHY_DEFINITIONS.filter(
  (def) => def.ranked
)

export type TrophyRankTier = 'super' | 'mega' | 'crown'
export const MAX_TROPHY_RANK = 25
export const TROPHY_RANK_TIERS = [
  { tier: 'crown', maxRank: 1, prefix: '#1' },
  { tier: 'mega', maxRank: 5, prefix: 'Mega' },
  { tier: 'super', maxRank: MAX_TROPHY_RANK, prefix: 'Super' },
] as const

export type TrophyRank = { trophyId: string; rank: number; value: number }

// The achievements response can predate a claim or a nightly publication.
export function getTrophyDisplayStats(
  achievements: TrophyStats | undefined,
  trophies:
    | {
        ranks: TrophyRank[]
        starter: StarterStats | null
        claims: TrophyClaim[]
        memberMonths?: number
        storedPeakNetWorth: number | null
      }
    | undefined
): TrophyStats {
  const held = trophies?.ranks.find((rank) => rank.trophyId === 'net-worth')
  const starter =
    trophies &&
    (trophies.starter ??
      getPublicStarterStats(trophies.claims, trophies.memberMonths))
  return {
    ...achievements,
    ...starter,
    peakNetWorth: getNetWorthPeak(
      achievements?.peakNetWorth,
      trophies?.storedPeakNetWorth,
      held?.value
    ),
  }
}

function getNetWorthPeak(...peaks: (number | null | undefined)[]) {
  const values = peaks.filter(
    (value): value is number => value != null && Number.isFinite(value)
  )
  return values.length ? Math.max(...values) : undefined
}

export function getTrophyRankTier(
  rank: number | null | undefined
): TrophyRankTier | null {
  if (rank == null || !Number.isInteger(rank) || rank < 1) return null
  return TROPHY_RANK_TIERS.find((tier) => rank <= tier.maxRank)?.tier ?? null
}

export const getTopMilestone = (def: TrophyDefinition) =>
  def.milestones[def.milestones.length - 1]

/**
 * The nightly top 25 ranks everyone who has reached a trophy's first
 * milestone, whatever their tier (Tod, 29 Nov). A score below it can't rank.
 */
export const getRankThreshold = (def: TrophyDefinition) =>
  def.milestones[0].threshold

/** The milestone a ranked score has reached, which names its title. */
export const getRankMilestone = (def: TrophyDefinition, value: number) =>
  getHighestMilestone(def, value) ?? def.milestones[0]

/** Prefix the milestone reached by the current score, e.g. "Super Guardian Angel". */
export function getTrophyRankTitle(
  def: TrophyDefinition,
  tier: TrophyRankTier,
  value: number
) {
  const { prefix } = TROPHY_RANK_TIERS.find((t) => t.tier === tier)!
  const name = Number.isFinite(value)
    ? getRankMilestone(def, value).name
    : def.label
  return `${prefix} ${name}`
}

/**
 * Whether a rank shows its Super, Mega or #1 pin art: drawn from the top
 * milestone, so only for a score that has reached it. Other holders keep
 * their milestone's art inside the rank ring.
 */
export const hasRankPinArt = (def: TrophyDefinition, value: number) =>
  Number.isFinite(value) &&
  getRankMilestone(def, value).id === getTopMilestone(def).id

export function getHeldTrophyTitles(ranks: TrophyRank[]) {
  // Start in trophy order. A stable sort by rank groups the tiers and retains ties.
  const titles = RANKED_TROPHY_DEFINITIONS.flatMap((definition) => {
    const held = ranks.find((r) => r.trophyId === definition.id)
    const tier = getTrophyRankTier(held?.rank)
    return held && tier
      ? [
          {
            definition,
            tier,
            rank: held.rank,
            value: held.value,
            milestone: getRankMilestone(definition, held.value),
            title: getTrophyRankTitle(definition, tier, held.value),
          },
        ]
      : []
  })
  return sortBy(titles, 'rank')
}

// Keep this mapping identical to the leagues query in update-trophy-ranks.ts.
export function getLeagueLevel(counts: {
  seasonsSilverOrHigher: number
  seasonsGoldOrHigher: number
  seasonsPlatinumOrHigher: number
  seasonsDiamondOrHigher: number
  seasonsMasters: number
}) {
  const hasSeason = (n: number) => Number.isFinite(n) && n >= 1
  if (hasSeason(counts.seasonsMasters))
    return 4 + Math.floor(counts.seasonsMasters)
  if (hasSeason(counts.seasonsDiamondOrHigher)) return 4
  if (hasSeason(counts.seasonsPlatinumOrHigher)) return 3
  if (hasSeason(counts.seasonsGoldOrHigher)) return 2
  return hasSeason(counts.seasonsSilverOrHigher) ? 1 : 0
}

const leagueNames = [
  'No Silver season yet',
  'Silver',
  'Gold',
  'Platinum',
  'Diamond',
]
const mastersUnit = (n: number) => `Masters season${n === 1 ? '' : 's'}`

export function formatLeagueRemaining(current: number, target: number) {
  if (target <= 4) return `a ${leagueNames[target]} season`
  const remaining = Math.max(0, target - Math.max(4, current))
  return `${remaining} more ${mastersUnit(remaining)}`
}

export const isStarterLesson = (def: TrophyDefinition) =>
  def.statKey === 'questsOpened' || def.statKey === 'loanChestViewed'

export const isStarterTrophy = (def: TrophyDefinition) =>
  def.category === 'starter'

export const requiresTrophyBackfill = (def: TrophyDefinition) =>
  isStarterTrophy(def) || PRELAUNCH_HELD_LADDER_IDS.includes(def.id)

/**
 * No claims or prize previews until the launch backfill has recorded what an
 * older account already held. Visitors pass only the public claims and
 * laddersReady. They never receive the owner's starter stats.
 */
export function getTrophyDefinitionsFor(
  starterReady: boolean,
  laddersReady: boolean = starterReady,
  options: {
    starter?: StarterStats | null
    publicClaims?: TrophyMilestoneRef[]
  } = {}
): TrophyDefinition[] {
  const { starter, publicClaims } = options
  return TROPHY_DEFINITIONS.filter(
    (d) =>
      (!starter || sendsStat(d, starter)) &&
      (starterReady ||
        !isStarterTrophy(d) ||
        publicClaims?.some(
          (claim) =>
            claim.trophyId === d.id && getMilestone(d, claim.milestoneId)
        )) &&
      (laddersReady || !PRELAUNCH_HELD_LADDER_IDS.includes(d.id))
  )
}

/**
 * The Account Age milestones that pay an account from before Getting Started
 * launched nothing: those whose anniversary falls before launch, reached yet
 * or not. Until a launch time is set, all of them. None for an account created
 * at or after launch. A fixed list, so a claim that crosses an anniversary
 * can't pay one, and the page never offers a prize for one.
 */
function getPrelaunchAccountAge(
  createdTime: number,
  startTime: number | null
): TrophyClaim[] {
  if (!Number.isFinite(createdTime)) return []
  if (starterTrophiesLaunched(createdTime, startTime)) return []
  const accountAge = getTrophyDefinition(ACCOUNT_AGE_TROPHY_ID)
  return (accountAge?.milestones ?? []).flatMap((m) => {
    // Reached on the anniversary, as get-user-achievements counts it.
    const reachedTime = getAccountAnniversaryTime(createdTime, m.threshold)
    return starterTrophiesLaunched(reachedTime, startTime)
      ? []
      : [
          {
            trophyId: ACCOUNT_AGE_TROPHY_ID,
            milestoneId: m.id,
            claimedTime: reachedTime,
          },
        ]
  })
}

/** Milestones that pay this account nothing (getPrelaunchAccountAge). */
export const getNoPrizeMilestones = (
  createdTime: number,
  startTime: number | null = STARTER_TROPHIES_START_TIME
): TrophyMilestoneRef[] =>
  getPrelaunchAccountAge(createdTime, startTime).map(
    ({ trophyId, milestoneId }) => ({ trophyId, milestoneId })
  )

/**
 * Claims an account holds without claiming them: the Account Age milestones it
 * reached before Getting Started launched (getPrelaunchAccountAge), each from
 * its anniversary. Later anniversaries are claimed and paid as usual. Not
 * stored: the API adds them to the stored claims whenever it reads them
 * (mergeTrophyClaims).
 */
export function getAutomaticClaims(
  createdTime: number,
  now: number = Date.now(),
  startTime: number | null = STARTER_TROPHIES_START_TIME
): TrophyClaim[] {
  if (!Number.isFinite(now)) return []
  return getPrelaunchAccountAge(createdTime, startTime).filter(
    (c) => c.claimedTime <= now
  )
}

const ACCOUNT_AGE_TROPHY_ID = 'account-age'

/** Stored claims plus the automatic ones not stored, oldest first. */
export function mergeTrophyClaims(
  stored: TrophyClaim[],
  automatic: TrophyClaim[]
): TrophyClaim[] {
  const key = (c: TrophyClaim) => `${c.trophyId}/${c.milestoneId}`
  const storedKeys = new Set(stored.map(key))
  return sortBy(
    [...stored, ...automatic.filter((c) => !storedKeys.has(key(c)))],
    'claimedTime',
    'trophyId',
    'milestoneId'
  )
}

/** Drops a retired trophy the account has none of: it can't be started now. */
export function withoutUnstartedRetired(
  defs: TrophyDefinition[],
  stats: TrophyStats,
  claims: TrophyMilestoneRef[]
): TrophyDefinition[] {
  return defs.filter((d) => {
    if (!d.retired) return true
    const value = stats[d.statKey]
    return (
      (value !== undefined && Number.isFinite(value) && value > 0) ||
      claims.some((c) => c.trophyId === d.id)
    )
  })
}

// Use claimed thresholds for public progress. The 500-trade rule can unlock
// trade steps below their target, so visitors see Done and no pin count for
// those five trophies. Only Member publishes its live count after a claim.
export function getPublicStarterStats(
  claims: TrophyClaim[],
  memberMonths?: number
): TrophyStats {
  const shown: TrophyStats = {}
  for (const def of starterDefinitions) {
    const claimed = getHighestClaimedMilestone(def, claims)
    if (!claimed) continue
    const value =
      def.statKey === 'paidMembership' ? memberMonths : claimed.threshold
    if (value != null && Number.isSafeInteger(value) && value >= 0)
      shown[def.statKey] = value
  }
  return shown
}

/** The backfill can record a receipt without a claim, and an admin unclaim
 * keeps receipts. For hidden stats, show only claimed milestones. */
export function getPublicRewarded(
  rewarded: TrophyMilestoneRef[],
  claims: TrophyMilestoneRef[]
): TrophyMilestoneRef[] {
  const privateIds = new Set(
    TROPHY_DEFINITIONS.filter(
      (d) =>
        isStarterTrophy(d) &&
        HIDDEN_STARTER_STAT_KEYS.some((key) => key === d.statKey)
    ).map((d) => d.id)
  )
  return rewarded.filter(
    (r) =>
      !privateIds.has(r.trophyId) ||
      claims.some(
        (c) => c.trophyId === r.trophyId && c.milestoneId === r.milestoneId
      )
  )
}

/** The top milestone threshold, or 0 if no trophy measures it.
 * Member keeps displaying paid months beyond this threshold. */
export function getStarterStatCap(key: StarterStatKey): number {
  const thresholds = TROPHY_DEFINITIONS.filter(
    (d) => isStarterTrophy(d) && d.statKey === key
  ).flatMap((d) => d.milestones.map((m) => m.threshold))
  return Math.max(0, ...thresholds.filter((t) => Number.isFinite(t)))
}

// Trophy mana keeps the quest reductions. Capping it at face value lets
// future members claim now without missing out on mana.
export function getTrophyRewardMultiplier(tier: EffectiveTier): number {
  const multiplier = getEffectiveBonusMultiplier(tier, 'quest')
  return Number.isFinite(multiplier) && multiplier > 0
    ? Math.min(multiplier, 1)
    : 0
}

// ---------------------------------------------------------------------------
// Prizes
// ---------------------------------------------------------------------------

/** What this effective tier collects of a trophy prize. */
export const getTrophyPrizeStanding = (tier: EffectiveTier): PrizeStanding =>
  getPrizeStanding(tier, getTrophyRewardMultiplier(tier))

type BonusEligibility = Parameters<
  typeof resolveEffectiveTier
>[0]['bonusEligibility']

/** Flagged and bonus-blocked accounts: the standings that cut a prize. */
export const isPrizeStandingCut = (bonusEligibility: BonusEligibility) =>
  bonusEligibility === 'requires_verification' ||
  bonusEligibility === 'ineligible'

/**
 * The effective tier that sets an account's trophy prizes. Unlike other
 * bonuses, a flag or a bonus block outranks any membership, paid or free
 * (Tod, 29 Nov): such an account collects nothing, and the prize waits,
 * unrecorded, until its standing clears.
 */
export function resolveTrophyPrizeTier(args: {
  entitlements: UserEntitlement[] | undefined
  bonusEligibility: BonusEligibility
  now?: number
}): EffectiveTier {
  const { entitlements, bonusEligibility, now } = args
  return isPrizeStandingCut(bonusEligibility)
    ? resolveEffectiveTier({ entitlements: undefined, bonusEligibility })
    : resolveEffectiveTier({ entitlements, bonusEligibility, now })
}

/** Active entitlements that are not free membership days. */
export const getPaidEntitlements = (
  entitlements: UserEntitlement[] | undefined
) => entitlements?.filter((e) => e.metadata?.membershipGrantId == null)

// Who is collecting. Newcomer pays new accounts differently, and standing
// reduces what flagged and bonus-blocked accounts get.
export type TrophyPrizeAccount = MembershipPrizeAccount & {
  // Only Newcomer uses the signup date to decide the prize.
  isStarterAccount: boolean
  // Milestones that pay it nothing (getNoPrizeMilestones), even when a
  // higher claim records them.
  noPrize: TrophyMilestoneRef[]
  standing: PrizeStanding
  // Freezes the account can still take before TROPHY_FREEZE_LIMIT. Left
  // out, no limit is applied here (claim-trophy applies it when paying).
  freezeRoom?: number
}

/** Whether the account's standing lets it collect anything at all. */
export const collectsTrophyPrizes = (account: TrophyPrizeAccount | undefined) =>
  !!account &&
  (account.standing.manaMultiplier > 0 ||
    account.standing.freezes ||
    account.standing.membership)

/**
 * Trophy freezes stop at 30 held, on every trophy (Tod, 29 Nov). The shop's
 * lower limits apply to buying only, so new accounts can go past them.
 * Freezes a claim can't fit are not paid; a milestone not yet claimed keeps
 * its freezes.
 */
export const TROPHY_FREEZE_LIMIT = 30

/** Room under the trophy limit for an account holding this many freezes. */
export const getTrophyFreezeRoom = (held: number) =>
  Math.max(TROPHY_FREEZE_LIMIT - (Number.isFinite(held) ? held : 0), 0)

export type TrophyMilestonePrize = {
  milestone: TrophyMilestone
  // The milestone's prize, before any reduction for account standing.
  base: TrophyPrizeTotal
  // What this account collects of it.
  prize: TrophyPrizeTotal
}

/**
 * What this account collects from each of the given milestones. A milestone
 * that would pay it nothing is left out: claim-trophy records no payment for
 * it, so it can still pay later if the account's standing changes.
 */
export function getMilestonePrizesFor(
  definition: TrophyDefinition,
  milestones: TrophyMilestone[],
  account: TrophyPrizeAccount
): TrophyMilestonePrize[] {
  // Lowest milestone first, as claim-trophy pays them.
  const { freezeRoom } = account
  let room =
    freezeRoom === undefined
      ? Infinity
      : Number.isFinite(freezeRoom)
      ? Math.max(Math.floor(freezeRoom), 0)
      : 0
  const noPrize = getClaimedMilestoneIds(account.noPrize, definition.id)
  return milestones
    .filter((milestone) => !noPrize.has(milestone.id))
    .map((milestone) => {
      const base = totalPrizes([
        getMilestonePrize(definition.id, milestone, {
          isStarterAccount: account.isStarterAccount,
        }),
      ])
      const prize = applyPrizeStanding(base, account.standing)
      const freezes = Math.min(prize.freezes, room)
      room -= freezes
      return { milestone, base, prize: { ...prize, freezes } }
    })
    .filter(({ prize }) => !isEmptyPrizeTotal(prize))
}

/** What claiming this milestone would collect, including unpaid lower ones. */
export function getTrophyClaimPrize(
  definition: TrophyDefinition,
  milestone: TrophyMilestone,
  rewarded: TrophyMilestoneRef[],
  account: TrophyPrizeAccount
): TrophyPrizeTotal {
  const paid = getClaimedMilestoneIds(rewarded, definition.id)
  const unpaid = definition.milestones.filter(
    (m) => m.threshold <= milestone.threshold && !paid.has(m.id)
  )
  return addPrizeTotals(
    getMilestonePrizesFor(definition, unpaid, account).map((p) => p.prize)
  )
}

/**
 * The claimed milestones at or below this one. Collecting on a milestone
 * claimed earlier pays for these and no others: claim-trophy skips the stat
 * check then, so it must not claim or pay a lower milestone that isn't claimed.
 */
export function getClaimedMilestonesUpTo(
  definition: TrophyDefinition,
  milestone: TrophyMilestone,
  claimedIds: ReadonlySet<string>
): TrophyMilestone[] {
  return definition.milestones.filter(
    (m) => m.threshold <= milestone.threshold && claimedIds.has(m.id)
  )
}

/**
 * What collecting on a milestone claimed earlier pays: the unpaid prizes of
 * the claimed milestones at or below it. Not for Net Worth, which is claimed
 * afresh against the current value each time (getTrophyClaimPrize).
 */
export function getTrophyCollectPrize(
  definition: TrophyDefinition,
  milestone: TrophyMilestone,
  claimedIds: ReadonlySet<string>,
  rewarded: TrophyMilestoneRef[],
  account: TrophyPrizeAccount
): TrophyPrizeTotal {
  const paid = getClaimedMilestoneIds(rewarded, definition.id)
  const unpaid = getClaimedMilestonesUpTo(
    definition,
    milestone,
    claimedIds
  ).filter((m) => !paid.has(m.id))
  return addPrizeTotals(
    getMilestonePrizesFor(definition, unpaid, account).map((p) => p.prize)
  )
}

/**
 * This milestone's own unpaid prize, without the lower ones a claim would also
 * collect. For lists that show each milestone on its own row, so the amounts
 * don't add up twice.
 */
export function getOwnMilestonePrize(
  definition: TrophyDefinition,
  milestone: TrophyMilestone,
  rewarded: TrophyMilestoneRef[],
  account: TrophyPrizeAccount
): TrophyPrizeTotal {
  if (getClaimedMilestoneIds(rewarded, definition.id).has(milestone.id))
    return addPrizeTotals([])
  return addPrizeTotals(
    getMilestonePrizesFor(definition, [milestone], account).map((p) => p.prize)
  )
}

/** Would this milestone itself pay if only the owner's standing changed? */
export function isTrophyPrizePaused(
  definition: TrophyDefinition,
  milestone: TrophyMilestone,
  rewarded: TrophyMilestoneRef[],
  account: TrophyPrizeAccount | undefined
): boolean {
  if (!account || collectsTrophyPrizes(account)) return false
  const fullPrize = getOwnMilestonePrize(definition, milestone, rewarded, {
    ...account,
    standing: getTrophyPrizeStanding('free'),
  })
  return !isEmptyPrizeTotal(fullPrize)
}

// Stay in the Loop replaces the push notification bonus older accounts were
// paid (PUSH_NOTIFICATION_BONUS). An account that already has that bonus is
// paid no mana for this milestone: claim-trophy checks.
export const PUSH_BONUS_MILESTONE: TrophyMilestoneRef = {
  trophyId: 'starter-push',
  milestoneId: 'stay-in-the-loop',
}

// How the membership days of a paid prize ended up.
// - started: running now. banked: saved for later. applied: extended paid time.
// - capped: the account already holds the most free days allowed.
// - duplicate: granted by an earlier attempt that has since run out.
// - pending: not granted yet; the claim and the scheduler retry it.
// - skipped: not granted. Either the prize is days of your paid tier and
//   there is none (tier 'paid-tier'; it can be collected later), or the
//   account could no longer be paid when the days came to be granted.
export type TrophyMembershipOutcome =
  | 'started'
  | 'banked'
  | 'applied'
  | 'capped'
  | 'duplicate'
  | 'pending'
  | 'skipped'

export type TrophyMembershipResult = {
  tier: TrophyMembershipPrize['tier']
  days: number
  // Fewer than `days` when the holding cap cut the grant short.
  grantedDays: number
  outcome: TrophyMembershipOutcome
  // The grant's actual disposition, including the paid tier and converted time.
  benefit?: MembershipPrizePreview
}

/** What a claim paid, as claim-trophy returns it. */
export type TrophyClaimPrize = {
  mana: number
  freezes: number
  membership: TrophyMembershipResult[]
}

export const EMPTY_CLAIM_PRIZE: TrophyClaimPrize = {
  mana: 0,
  freezes: 0,
  membership: [],
}

export const isEmptyClaimPrize = (prize: TrophyClaimPrize) =>
  !(prize.mana > 0) && !(prize.freezes > 0) && prize.membership.length === 0

const MEMBERSHIP_CAP_DAYS = MAX_FREE_MEMBERSHIP_HELD_MS / DAY_MS
const MEMBERSHIP_OUTCOME_TEXT: Record<TrophyMembershipOutcome, string> = {
  started: 'started',
  banked: 'saved for later',
  applied: 'added to your membership',
  capped: `${MEMBERSHIP_CAP_DAYS}-day limit reached`,
  duplicate: 'already added',
  pending: 'on its way',
  skipped: 'needs a paid membership',
}

const MEMBERSHIP_TIER_DISPLAY_ORDER: TrophyMembershipPrize['tier'][] = [
  'premium',
  'plus',
  'basic',
  'paid-tier',
]
const MEMBERSHIP_OUTCOME_DISPLAY_ORDER: TrophyMembershipOutcome[] = [
  'started',
  'banked',
  'applied',
  'pending',
  'capped',
  'duplicate',
  'skipped',
]

/**
 * Adds up the membership parts that share a tier and an outcome, best tier
 * first: a claim of a whole ladder has up to eight parts, too many to list.
 */
export function summarizeMembershipResults(
  results: TrophyMembershipResult[]
): TrophyMembershipResult[] {
  const groups = Object.values(
    groupBy(results, (r) =>
      [r.tier, r.outcome, r.benefit && membershipBenefitKey(r.benefit)].join(
        '/'
      )
    )
  )
  return sortBy(
    groups.map((group) => ({
      tier: group[0].tier,
      days: sumBy(group, 'days'),
      grantedDays: sumBy(group, (r) =>
        Number.isFinite(r.grantedDays) ? r.grantedDays : 0
      ),
      outcome: group[0].outcome,
      benefit: group[0].benefit
        ? group.map((r) => r.benefit!).reduce(addMembershipBenefits)
        : undefined,
    })),
    (r) => MEMBERSHIP_TIER_DISPLAY_ORDER.indexOf(r.tier),
    (r) => MEMBERSHIP_OUTCOME_DISPLAY_ORDER.indexOf(r.outcome)
  )
}

/** The prize a claim paid as a plain total, without the grant outcomes. */
export const toPrizeTotal = (prize: TrophyClaimPrize): TrophyPrizeTotal => ({
  mana: prize.mana,
  freezes: prize.freezes,
  membership: prize.membership.map(({ tier, days }) => ({ tier, days })),
})

/** One short line per membership part, e.g. "3 days of Plus: started". */
export function formatMembershipResult(result: TrophyMembershipResult) {
  const { tier, days, grantedDays, outcome, benefit } = result
  if (benefit) return membershipPrizeText(benefit).claimed
  if (tier === 'paid-tier' && outcome === 'skipped')
    return membershipPrizeText({ kind: 'subscribe', durationMs: days * DAY_MS })
      .claimed
  const [label] = formatPrizeParts({
    mana: 0,
    freezes: 0,
    membership: [{ tier, days }],
  })
  const text =
    outcome === 'skipped' && tier !== 'paid-tier'
      ? 'not added'
      : MEMBERSHIP_OUTCOME_TEXT[outcome]
  const cut =
    (outcome === 'started' || outcome === 'banked' || outcome === 'applied') &&
    Number.isFinite(grantedDays) &&
    grantedDays > 0 &&
    grantedDays < days
  if (!cut) return `${label}: ${text}`
  // Rounded down, so a cut grant never reads as the full prize. Since 29 Nov
  // trophy days skip the holding cap, so a short grant is an older capped one
  // or the rest of one that ended early; the reason isn't shown.
  const amount = formatMembershipDays(Math.round(grantedDays * DAY_MS))
  return `${label}: ${text} (${amount})`
}

export function getTrophyDefinition(
  trophyId: string
): TrophyDefinition | undefined {
  return DEFINITIONS_BY_ID.get(trophyId)
}

export function getMilestone(
  def: TrophyDefinition,
  milestoneId: string
): TrophyMilestone | undefined {
  return def.milestones.find((m) => m.id === milestoneId)
}

// The stat a trophy measures, from achievement stats. Missing or non-finite
// values count as zero.
export function getTrophyStatValue(
  def: TrophyDefinition,
  stats: TrophyStats
): number {
  const value = Number(stats[def.statKey])
  return Number.isFinite(value) ? value : 0
}

export function isMilestoneReached(milestone: TrophyMilestone, value: number) {
  return value >= milestone.threshold
}

/** The highest milestone reached at this stat value, or null. */
export function getHighestMilestone(
  def: TrophyDefinition,
  value: number
): TrophyMilestone | null {
  let highest: TrophyMilestone | null = null
  for (const m of def.milestones) {
    if (isMilestoneReached(m, value)) highest = m
    else break
  }
  return highest
}

/** The first milestone not yet reached at this stat value, or null at the top. */
export function getNextMilestone(
  def: TrophyDefinition,
  value: number
): TrophyMilestone | null {
  return def.milestones.find((m) => !isMilestoneReached(m, value)) ?? null
}

export type ComputedTrophyProgress = {
  trophyId: string
  currentValue: number
  highestMilestone: TrophyMilestone | null
  nextMilestone: TrophyMilestone | null
}

export function computeTrophyProgress(
  def: TrophyDefinition,
  stats: TrophyStats
): ComputedTrophyProgress {
  const currentValue = getTrophyStatValue(def, stats)
  return {
    trophyId: def.id,
    currentValue,
    highestMilestone: getHighestMilestone(def, currentValue),
    nextMilestone: getNextMilestone(def, currentValue),
  }
}

export function computeAllTrophyProgress(
  stats: TrophyStats,
  defs: TrophyDefinition[] = TROPHY_DEFINITIONS
): ComputedTrophyProgress[] {
  return defs.map((def) => computeTrophyProgress(def, stats))
}

/** Milestones reached across the given trophies. */
export function countReachedMilestones(
  stats: TrophyStats,
  defs: TrophyDefinition[] = TROPHY_DEFINITIONS
): number {
  let count = 0
  for (const def of defs) {
    const value = getTrophyStatValue(def, stats)
    count += def.milestones.filter((m) => isMilestoneReached(m, value)).length
  }
  return count
}

export function getTotalPossibleMilestones(
  defs: TrophyDefinition[] = TROPHY_DEFINITIONS
): number {
  return defs.reduce((sum, d) => sum + d.milestones.length, 0)
}

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

export type TrophyClaim = {
  trophyId: string
  milestoneId: string
  claimedTime: number
}

export type TrophyMilestoneRef = { trophyId: string; milestoneId: string }

/** What a paid milestone gave its owner, as recorded when it was paid. */
export type TrophyPaidPrize = TrophyMilestoneRef & { prize: TrophyPrizeTotal }

type TrophyMilestonePair = {
  definition: TrophyDefinition
  milestone: TrophyMilestone
}

export type OnboardingMilestone = TrophyMilestonePair

const starterDefinitions = TROPHY_DEFINITIONS.filter(isStarterTrophy)
const accountAge = DEFINITIONS_BY_ID.get('account-age')!
// The order new accounts are walked through, easiest first (Tod, 1 Dec). The
// "come back another day" ones go last: we don't want to tell people to leave.
// Every starter milestone appears once (trophies.test.ts checks).
export const ONBOARDING_ORDER: readonly (readonly [string, string])[] = [
  ['account-age', 'newcomer'],
  ['starter-trades', 'first-trade'],
  ['starter-views', 'look-around'],
  ['starter-quests', 'open-quests'],
  ['starter-topics', 'pick-your-topics'],
  ['starter-sells', 'first-sale'],
  ['starter-limit-orders', 'limit-order'],
  ['starter-views', 'window-shopper'],
  ['starter-wins', 'called-it'],
  ['starter-trades', 'hat-trick'],
  ['starter-markets', 'curious'],
  ['starter-trades', 'high-five'],
  ['starter-views', 'sightseer'],
  ['starter-trades', 'getting-going'],
  ['starter-markets', 'explorer'],
  ['starter-push', 'stay-in-the-loop'],
  ['starter-questions', 'first-question'],
  ['starter-referrals', 'bring-a-friend'],
  ['starter-wins', 'hot-hand'],
  ['starter-views', 'well-read'],
  ['starter-markets', 'globetrotter'],
  ['starter-trades', 'in-the-groove'],
  ['starter-markets', 'cartographer'],
  ['starter-membership', 'member'],
  ['starter-loan-chest', 'loan-chest'],
  ['starter-days', 'back-again'],
  ['starter-days', 'three-days'],
  ['starter-days', 'five-days'],
  ['starter-days', 'full-week'],
  ['starter-days', 'ten-days'],
]

export const ONBOARDING_MILESTONES: OnboardingMilestone[] =
  ONBOARDING_ORDER.flatMap(([trophyId, milestoneId]) => {
    const definition =
      trophyId === accountAge.id
        ? accountAge
        : starterDefinitions.find((d) => d.id === trophyId)
    const milestone = definition && getMilestone(definition, milestoneId)
    return definition && milestone ? [{ definition, milestone }] : []
  })

export function getClaimableOnboardingMilestones(
  starterStats: StarterStats | null,
  claims: TrophyClaim[]
) {
  if (!starterStats) return []
  return ONBOARDING_MILESTONES.filter(
    ({ definition, milestone }) =>
      isMilestoneReached(
        milestone,
        getTrophyStatValue(definition, starterStats)
      ) &&
      !claims.some(
        (c) => c.trophyId === definition.id && c.milestoneId === milestone.id
      )
  )
}

// An API from before a starter stat existed (mid-deploy) leaves it out. Its
// milestones can't be reached through that API, so don't suggest them.
const sendsStat = (definition: TrophyDefinition, stats: StarterStats) =>
  !isStarterTrophy(definition) ||
  (stats as TrophyStats)[definition.statKey] !== undefined

export type RemainingOnboardingMilestone = OnboardingMilestone & {
  value: number
}

/** Starter milestones still to do, in the set order, one per trophy (its
 * lowest). Next trophy shows the first; its arrows skip through the rest. */
export function getRemainingOnboardingMilestones(
  starterStats: StarterStats | null,
  claims: TrophyClaim[]
): RemainingOnboardingMilestone[] {
  if (!starterStats) return []
  const remaining = ONBOARDING_MILESTONES.flatMap(
    ({ definition, milestone }) => {
      if (!sendsStat(definition, starterStats)) return []
      const value = getTrophyStatValue(definition, starterStats)
      const claimed = claims.some(
        (c) => c.trophyId === definition.id && c.milestoneId === milestone.id
      )
      return claimed || isMilestoneReached(milestone, value)
        ? []
        : [{ definition, milestone, value }]
    }
  )
  return uniqBy(remaining, (r) => r.definition.id)
}

export function getNextOnboardingMilestone(
  starterStats: StarterStats | null,
  claims: TrophyClaim[]
): RemainingOnboardingMilestone | null {
  return getRemainingOnboardingMilestones(starterStats, claims)[0] ?? null
}

// What to do for the next "Getting started" milestone, and where.
export type StarterMilestoneHint = { text: string; cta: string; href: string }

export function getStarterMilestoneHint(next: {
  definition: TrophyDefinition
  milestone: TrophyMilestone
  value: number
}): StarterMilestoneHint {
  const { definition } = next
  const { text: cta, href } = definition.link ?? FIND_MARKET
  return { cta, href, text: getStarterHintText(next) }
}

function getStarterHintText(next: {
  definition: TrophyDefinition
  milestone: TrophyMilestone
  value: number
}): string {
  const { definition, milestone, value } = next
  const gap = milestone.threshold - value
  const remaining = Number.isFinite(gap) ? Math.max(1, Math.ceil(gap)) : 1
  const minimum = `${formatMoney(STARTER_MIN_TRADE_AMOUNT)} or more`
  switch (definition.statKey) {
    case 'starterDays':
      return remaining === 1
        ? `Trade ${minimum} on another day`
        : `Trade ${minimum} on ${remaining} more days`
    case 'starterMarkets':
      return remaining === 1
        ? `Trade ${minimum} in one more market`
        : `Trade ${minimum} in ${remaining} more markets`
    case 'starterViews':
      return remaining === 1
        ? 'Open one more market'
        : `Open ${remaining} more markets`
    case 'starterWins':
      return remaining === 1
        ? 'Make a profit on a market that resolves'
        : `Make a profit on ${remaining} more markets that resolve`
    case 'starterSells':
      return `Sell ${minimum} of a position`
    case 'starterLimitOrders':
      return 'Place a limit order that fills'
    case 'topicsFollowed':
      return remaining === 1
        ? 'Follow one more topic'
        : `Follow ${remaining} more topics`
    case 'pushEnabled':
      return 'Turn on push notifications in the app'
    case 'starterPopularMarkets':
      return `Ask a public question that gets ${STARTER_QUESTION_MIN_TRADERS} traders`
    case 'starterReferrals':
      return 'Invite a friend who signs up'
    case 'questsOpened':
      return 'Find your daily and weekly quests under Streak on Home'
    case 'loanChestViewed':
      return 'Learn how the loan chest works without borrowing mana'
    case 'paidMembership':
      return 'Become a member'
    default:
      return milestone.threshold === 1
        ? `Make a trade of ${minimum}`
        : `Make ${remaining} more ${
            remaining === 1 ? 'trade' : 'trades'
          } of ${minimum}, one per market per day`
  }
}

const isKnownClaim = (claim: TrophyClaim) => {
  const def = getTrophyDefinition(claim.trophyId)
  return !!def && !!getMilestone(def, claim.milestoneId)
}

export function getClaimedMilestoneIds(
  claims: TrophyMilestoneRef[],
  trophyId: string
): Set<string> {
  return new Set(
    claims.filter((c) => c.trophyId === trophyId).map((c) => c.milestoneId)
  )
}

/** Highest claimed milestone of a trophy, ignoring ids no longer defined. */
export function getHighestClaimedMilestone(
  def: TrophyDefinition,
  claims: TrophyClaim[]
): TrophyMilestone | null {
  const claimed = getClaimedMilestoneIds(claims, def.id)
  let highest: TrophyMilestone | null = null
  for (const m of def.milestones) {
    if (claimed.has(m.id)) highest = m
  }
  return highest
}

/** Claimed milestones across all trophies, ignoring ids no longer defined. */
export function countClaimedMilestones(claims: TrophyClaim[]): number {
  const seen = new Set<string>()
  for (const c of claims) {
    if (isKnownClaim(c)) seen.add(`${c.trophyId}/${c.milestoneId}`)
  }
  return seen.size
}

/**
 * What claiming `milestoneId` records: that milestone and every lower one, as
 * long as the stat has reached it. Returns null if it has not been reached.
 * Already-claimed milestones are included; the insert skips them.
 */
export function getMilestonesToClaim(
  def: TrophyDefinition,
  milestoneId: string,
  value: number
): TrophyMilestone[] | null {
  const target = getMilestone(def, milestoneId)
  if (!target || !isMilestoneReached(target, value)) return null
  return def.milestones.filter((m) => m.threshold <= target.threshold)
}

/** Reached milestones not yet claimed, across the given trophies. */
export function getClaimableMilestones(
  stats: TrophyStats,
  claims: TrophyClaim[],
  defs: TrophyDefinition[] = TROPHY_DEFINITIONS
): TrophyMilestonePair[] {
  return defs.flatMap((definition) => {
    const value = getTrophyStatValue(definition, stats)
    const claimed = getClaimedMilestoneIds(claims, definition.id)
    return definition.milestones
      .filter((m) => isMilestoneReached(m, value) && !claimed.has(m.id))
      .map((milestone) => ({ definition, milestone }))
  })
}

export function countUnclaimedReachedMilestones(
  stats: TrophyStats,
  claims: TrophyClaim[],
  defs: TrophyDefinition[] = TROPHY_DEFINITIONS
): number {
  return getClaimableMilestones(stats, claims, defs).length
}

/** Show the highest new milestone per trophy. Record every new key, including
 * lower milestones and trophies represented by the summary. */
export function selectTrophyUnlockToasts(
  ready: TrophyMilestonePair[],
  seen: ReadonlySet<string>
) {
  const highest = new Map<string, TrophyMilestonePair>()
  const newKeys: string[] = []
  for (const pair of ready) {
    const { definition, milestone } = pair
    const key = `${definition.id}/${milestone.id}`
    if (seen.has(key)) continue
    newKeys.push(key)
    const previous = highest.get(definition.id)
    if (!previous || milestone.threshold > previous.milestone.threshold) {
      highest.set(definition.id, pair)
    }
  }
  const milestones = [...highest.values()].slice(0, 3)
  return { milestones, moreCount: highest.size - milestones.length, newKeys }
}

/** UTC signup anniversary at a whole number of calendar months, expressed
 * in years. Clamp the day to month end, as Postgres interval addition does. */
export function getAccountAnniversaryTime(createdTime: number, years: number) {
  const d = new Date(createdTime)
  const year = d.getUTCFullYear()
  const month = d.getUTCMonth() + Math.round(years * 12)
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return Date.UTC(
    year,
    month,
    Math.min(d.getUTCDate(), lastDay),
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds(),
    d.getUTCMilliseconds()
  )
}

/** Earned tiers reflect current net worth. Other claimed tiers stay earned. */
export function countEarnedMilestones(
  stats: TrophyStats,
  claims: TrophyClaim[],
  defs: TrophyDefinition[] = TROPHY_DEFINITIONS
): number {
  let count = 0
  for (const def of defs) {
    const value = getTrophyStatValue(def, stats)
    const claimed = getClaimedMilestoneIds(claims, def.id)
    count += def.milestones.filter(
      (m) =>
        isMilestoneReached(m, value) ||
        (def.id !== 'net-worth' && claimed.has(m.id))
    ).length
  }
  return count
}

// ---------------------------------------------------------------------------
// Profile showcase
// ---------------------------------------------------------------------------

// Claimed milestones needed to unlock each showcase pin slot.
export const SHOWCASE_SLOT_UNLOCKS = [0, 10, 25] as const
export const MAX_SHOWCASE_PINS = SHOWCASE_SLOT_UNLOCKS.length

export function getMaxShowcasePins(claimedCount: number): number {
  return SHOWCASE_SLOT_UNLOCKS.filter((needed) => claimedCount >= needed).length
}

// The league badge is derived from the user's current league, not a claim.
export const LEAGUE_SHOWCASE_PIN = 'league'
const TROPHY_PIN_PREFIX = 'trophy-'

/** Where a milestone's badge art is served from (web/public/trophy-badges):
 * a 256 px WebP of the subject on a transparent background. */
export const getTrophyBadgeImagePath = (
  trophyId: string,
  milestoneId: string
) => `/trophy-badges/${trophyId}/${milestoneId}.webp`

/** Rank pins share the milestone art directory. */
export const getTrophyRankBadgeImagePath = (
  trophyId: string,
  tier: TrophyRankTier
) => getTrophyBadgeImagePath(trophyId, tier)

export const getTrophyPinId = (trophyId: string) =>
  `${TROPHY_PIN_PREFIX}${trophyId}`

export function getTrophyIdFromPin(pin: string): string | null {
  return pin.startsWith(TROPHY_PIN_PREFIX)
    ? pin.slice(TROPHY_PIN_PREFIX.length)
    : null
}

/** Why these pins can't be saved, or null if they can. */
export function getShowcasePinsError(
  pins: string[],
  claims: TrophyClaim[]
): string | null {
  if (new Set(pins).size !== pins.length)
    return 'Each trophy can be pinned once'
  const maxPins = getMaxShowcasePins(countClaimedMilestones(claims))
  if (pins.length > maxPins) {
    return `You can pin ${maxPins} ${maxPins === 1 ? 'trophy' : 'trophies'}`
  }
  for (const pin of pins) {
    if (pin === LEAGUE_SHOWCASE_PIN) continue
    const trophyId = getTrophyIdFromPin(pin)
    const def = trophyId ? getTrophyDefinition(trophyId) : undefined
    if (!def || !getHighestClaimedMilestone(def, claims)) {
      return 'You can only pin trophies you have claimed'
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

// A claim is also evidence of a past tier, including one reached with a
// snapshot too old to update the stored peak. It never raises the current tier.
export function getNetWorthStatus(stats: TrophyStats, claims: TrophyClaim[]) {
  const def = DEFINITIONS_BY_ID.get('net-worth')!
  const value = getTrophyStatValue(def, stats)
  const current = getHighestMilestone(def, value)
  const claimed = getHighestClaimedMilestone(def, claims)
  const best = getHighestMilestone(
    def,
    getNetWorthPeak(stats.peakNetWorth, claimed?.threshold) ?? 0
  )
  const previousBest = best && best.threshold > value ? best : null
  return { current, previousBest, value }
}

// Rounded down by default, so a stat never shows a threshold it hasn't
// reached (9,999.75 is 9.9K, not 10K); 'up' for an amount still to go, so a
// positive gap never shows as 0.
export function formatTrophyValue(
  def: TrophyDefinition,
  value: number,
  rounding: 'down' | 'up' = 'down'
): string {
  const round = rounding === 'up' ? Math.ceil : Math.floor
  if (def.unit === 'months') {
    const months = Number.isFinite(value) ? Math.max(0, round(value)) : 0
    return `${months.toLocaleString('en-US')} ${
      months === 1 ? 'month' : 'months'
    }`
  }
  if (def.unit === 'league') {
    const level = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
    return leagueNames[level] ?? `${level - 4} ${mastersUnit(level - 4)}`
  }
  if (def.unit === 'years' && value > 0 && value < 2)
    return `${round(value * 12)}mo`
  if (def.unit === 'years') return `${(round(value * 10) / 10).toFixed(1)}yr`
  // Whole numbers: volume and dollar stats come with decimals.
  const whole = round(value).toLocaleString('en-US')
  const prefix = def.formatPrefix ?? ''
  const short = (n: number, suffix: string) =>
    `${prefix}${n.toFixed(1).replace(/.0$/, '')}${suffix}`
  if (prefix || def.unit === 'mana') {
    if (value >= 1_000_000) return short(round(value / 100_000) / 10, 'M')
    if (value >= 100_000) return `${prefix}${round(value / 1_000)}K`
    if (value >= 1_000) return short(round(value / 100) / 10, 'K')
    return `${prefix}${whole}`
  }
  return whole
}
