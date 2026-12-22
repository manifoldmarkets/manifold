import { DAY_MS } from '../util/time'
import { UserEntitlement } from './types'

export type ShopItemType =
  | 'instant' // Execute immediately (e.g., streak forgiveness)
  | 'time-limited' // Has expiration (e.g., 30-day badge)
  | 'permanent-toggleable' // Owned forever, can enable/disable (e.g., PAMPU skin)
  | 'earned' // Cannot be purchased, must be earned/claimed (e.g., charity champion)

export type ShopItemCategory =
  | 'badge'
  | 'avatar-border'
  | 'avatar-overlay'
  | 'avatar-accessory'
  | 'skin'
  | 'consumable'
  | 'hovercard'
  | 'merch'
  | 'ticket'

// Merch size/colour variant for clothing items. `color` is optional — items
// like the caps and the AGGC tee that ship in a single colour omit it.
export type MerchVariant = {
  size: string
  color?: string
  printfulSyncVariantId: string
}

// Slot system for mutual exclusivity
// Items with the same slot cannot be enabled simultaneously
// 'unique' slot means no conflicts with anything
export type ShopItemSlot =
  | 'hat' // avatar overlays like hats, ears, horns
  | 'profile-border' // avatar borders
  | 'profile-accessory' // accessories like monocle, thought bubbles
  | 'hovercard-background' // hovercard backgrounds
  | 'hovercard-border' // hovercard effects like glow, spinning border
  | 'button-yes' // YES button customization
  | 'button-no' // NO button customization
  | 'unique' // no conflicts - can be used with any other items
  | 'consumable' // instant-use items
  | 'badge' // badges (can stack)

// Display labels for slots - used in shop UI
export const SLOT_LABELS: Record<ShopItemSlot, string> = {
  hat: 'Hat',
  'profile-border': 'Border',
  'profile-accessory': 'Accessory',
  'hovercard-background': 'Background',
  'hovercard-border': 'Effect',
  'button-yes': 'YES Button',
  'button-no': 'NO Button',
  unique: 'Unique',
  consumable: 'Consumable',
  badge: 'Badge',
}

// Slots that are mutually exclusive (only one item per slot can be enabled)
export const EXCLUSIVE_SLOTS: ShopItemSlot[] = [
  'hat',
  'profile-border',
  'profile-accessory',
  'hovercard-background',
  'hovercard-border',
  'button-yes',
  'button-no',
]

// Get all entitlement IDs for items in a given slot
export const getEntitlementIdsForSlot = (slot: ShopItemSlot): string[] => {
  return SHOP_ITEMS.filter((item) => item.slot === slot).map(
    (item) => item.entitlementId ?? item.id
  )
}

// Get compatible slot names (slots this item can combine with)
export const getCompatibleSlots = (slot: ShopItemSlot): string[] => {
  // Unique items combine with everything
  if (slot === 'unique' || slot === 'consumable' || slot === 'badge') {
    return EXCLUSIVE_SLOTS.map((s) => SLOT_LABELS[s])
  }
  // Exclusive slots combine with other exclusive slots (but not their own)
  return EXCLUSIVE_SLOTS.filter((s) => s !== slot).map((s) => SLOT_LABELS[s])
}

// LEGACY: Categories where only one item can be enabled at a time
// @deprecated Use EXCLUSIVE_SLOTS instead
export const EXCLUSIVE_CATEGORIES: ShopItemCategory[] = [
  'avatar-border',
  'avatar-overlay',
  'avatar-accessory',
  'hovercard',
]

// LEGACY: Display labels for categories
// @deprecated Use SLOT_LABELS instead
export const CATEGORY_LABELS: Record<ShopItemCategory, string> = {
  badge: 'Badge',
  'avatar-border': 'Border',
  'avatar-overlay': 'Hat',
  'avatar-accessory': 'Accessory',
  skin: 'Button Skin',
  consumable: 'Consumable',
  hovercard: 'Hovercard',
  merch: 'Merch',
  ticket: 'Ticket',
}

// Get all entitlement IDs for items in a given category
export const getEntitlementIdsForCategory = (
  category: ShopItemCategory
): string[] => {
  return SHOP_ITEMS.filter((item) => item.category === category).map(
    (item) => item.entitlementId ?? item.id
  )
}

// Filter-pill category an item should appear under, overriding slot-based
// categorization. Applies only to the 5 standard pills (not all/merch/ticket/seasonal).
export type ShopItemFilterCategory =
  | 'hats'
  | 'avatar'
  | 'hovercard'
  | 'buttons'
  | 'other'

// Achievement requirement types
export type AchievementRequirementType =
  | 'streak' // currentBettingStreak
  | 'profit' // total profit
  | 'loss' // total loss (absolute value)
  | 'yesProfit' // profit from contracts where user was net-long YES
  | 'noProfit' // profit from contracts where user was net-long NO
  | 'volume' // total trading volume
  | 'donations' // $ donated to charity
  | 'referrals' // number of referrals
  | 'loan' // negative balance (loan amount)
  | 'seasonsPlatinum' // seasons finished platinum (div >= 4) or higher

export type AchievementRequirement = {
  type: AchievementRequirementType
  threshold: number
  description: string // e.g., "Reach a 100-day betting streak"
}

// Animation types — shared with display-config.ts to avoid circular imports
export type AnimationType =
  | 'hat-hover'
  | 'golden-glow'
  | 'badge-pulse'
  | 'propeller-spin'
  | 'fire-item'

// Seasonal availability window
export type SeasonalAvailability = {
  eventDate: { month: number; day: number } // e.g., { month: 12, day: 25 } for Christmas
  daysBuffer: number // 10 = 9 days before and 9 days after, 1 = only on the day
}

export type ShopItem = {
  id: string
  name: string
  description: string
  price: number // in mana (current selling price)
  originalPrice?: number // if set, shows strikethrough "was X" pricing
  type: ShopItemType
  duration?: number // ms, for time-limited items
  limit: 'one-time' | 'unlimited' // per-user purchase limit
  category: ShopItemCategory
  // Slot determines mutual exclusivity - items in the same slot can't be enabled together
  // 'unique' slot means no conflicts with anything
  slot: ShopItemSlot
  imageUrl?: string
  // Optional: different items can share an entitlement (e.g., 1mo and 1yr supporter badges)
  entitlementId?: string
  // If true, item has no toggle switch (always active when owned)
  alwaysEnabled?: boolean
  // Achievement requirement to unlock this item (optional)
  requirement?: AchievementRequirement
  // Seasonal availability window - can only purchase during this period (optional)
  seasonalAvailability?: SeasonalAvailability
  // Explicit conflicts - entitlement IDs that must be disabled when this item is enabled
  // (for items that affect the same slot but aren't in the same exclusive category)
  conflicts?: string[]
  // Animation types this item uses — drives the "Animated on X" display in the shop
  // (contexts are resolved from display-config.ts CONTEXT_CONFIG)
  animationTypes?: AnimationType[]
  // If true, item is hidden from shop unless user owns it
  hidden?: boolean
  // Global stock cap — total active purchases across all users (optional)
  maxStock?: number
  // If true, item is shown in UI but not purchasable (for "coming soon" states)
  comingSoon?: boolean
  // Timestamp when this item became user-visible. Drives the "NEW" badge.
  // Set on add or when unhiding an item; leave undefined to skip the badge.
  visibleSinceTime?: number
  // Force the item into a specific filter-pill category, overriding the
  // default slot-based mapping (e.g. 'unique'-slot items that should appear
  // under Hats or Avatar instead of Hovercard).
  filterOverride?: ShopItemFilterCategory
  // Merch-specific fields
  variants?: MerchVariant[]
  // Image carousel for merch cards: [{label, url}, ...]
  merchImages?: { label: string; url: string }[]
  // Per-colour image carousel for items with multiple colour variants.
  // Keyed by the same `color` string used in `variants`. When set, the card
  // swaps the carousel as the user picks a colour. Falls back to merchImages.
  merchImagesByColor?: Record<string, { label: string; url: string }[]>
  // Index of the image to show first in the carousel. Lets you keep the
  // natural Front-then-Back ordering of dots while landing the user on a
  // different image initially. Also used as the reset target on colour swap.
  defaultImageIndex?: number
}

// Get the entitlement ID for a shop item (defaults to item.id)
export const getEntitlementId = (item: ShopItem): string =>
  item.entitlementId ?? item.id

export const SHOP_ITEMS: ShopItem[] = [
  // Membership tiers - Plus/Pro/Premium
  {
    id: 'supporter-basic',
    name: 'Manifold Plus',
    description: '1.5x quest rewards, 1% daily free loans, margin loans (2x leverage)',
    price: 500,
    type: 'time-limited',
    duration: 30 * DAY_MS,
    limit: 'unlimited',
    category: 'badge',
    slot: 'badge',
    alwaysEnabled: true,
  },
  {
    id: 'supporter-plus',
    name: 'Manifold Pro',
    description: '2x quest rewards, 5% shop discount, 2% daily free loans, margin loans (3x leverage)',
    price: 2500,
    type: 'time-limited',
    duration: 30 * DAY_MS,
    limit: 'unlimited',
    category: 'badge',
    slot: 'badge',
    alwaysEnabled: true,
  },
  {
    id: 'supporter-premium',
    name: 'Manifold Premium',
    description: '3x quest rewards, 10% shop discount, 3% daily free loans, margin loans (4x leverage), animated badge',
    price: 10000,
    type: 'time-limited',
    duration: 30 * DAY_MS,
    limit: 'unlimited',
    category: 'badge',
    slot: 'badge',
    alwaysEnabled: true,
  },
  {
    id: 'avatar-golden-border',
    name: 'Golden Glow',
    description: 'A prestigious golden glow around your avatar',
    price: 25000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-border',
    slot: 'profile-border',
    animationTypes: ['golden-glow'],
  },
  {
    id: 'avatar-crown',
    name: 'Crown',
    description: 'A royal crown overlay — position it left, center, or right',
    price: 1000000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'unique', // Combines with everything
    filterOverride: 'hats',
  },
  {
    id: 'avatar-graduation-cap',
    hidden: true,
    name: 'Graduation Cap',
    description: 'A scholarly graduation cap on your avatar',
    price: 10000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  {
    id: 'streak-forgiveness',
    name: 'Streak Freeze',
    description: 'Protect your betting streak - adds one forgiveness point',
    price: 150,
    type: 'instant',
    limit: 'unlimited',
    category: 'consumable',
    slot: 'consumable',
  },
  {
    id: 'pampu-skin',
    name: 'Custom YES Button',
    description: 'Customize your YES button text: PAMPU, BULLISH, LFG, SEND IT, and more',
    price: 1000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'skin',
    slot: 'button-yes',
  },
  {
    id: 'hovercard-glow',
    name: 'Profile Border',
    description: 'Add a special border effect to your profile popup',
    price: 10000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'hovercard',
    slot: 'hovercard-border',
  },
  {
    id: 'hovercard-spinning-border',
    hidden: true,
    name: 'Spinning Glow Border',
    description: 'An animated spinning border effect on your profile popup',
    price: 50000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'hovercard',
    slot: 'hovercard-border',
  },
  {
    id: 'hovercard-royal-border',
    name: 'Royal Velvet Border',
    description: 'A luxurious red velvet curtain border with gold trim, fit for royalty',
    price: 12000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'hovercard',
    slot: 'hovercard-border',
  },
  {
    id: 'hovercard-royalty',
    name: 'Royalty Background',
    description: 'A regal purple and gold background for your profile popup',
    price: 2500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'hovercard',
    slot: 'hovercard-background',
  },
  {
    id: 'hovercard-mana-printer',
    hidden: true,
    name: 'Mana Printer Background',
    description: 'Money go brrr - a green money-themed background',
    price: 50000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'hovercard',
    slot: 'hovercard-background',
  },
  {
    id: 'hovercard-oracle',
    name: 'Starfield Background',
    description: 'A mystical starfield background with twinkling stars',
    price: 6500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'hovercard',
    slot: 'hovercard-background',
    visibleSinceTime: new Date('2026-04-20T19:00:00+09:30').getTime(),
  },
  {
    id: 'hovercard-trading-floor',
    name: 'Trading Floor Background',
    description: 'A stock ticker aesthetic for the serious trader',
    price: 6500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'hovercard',
    slot: 'hovercard-background',
  },
  {
    id: 'hovercard-trophy-pin',
    name: 'Trophy Pin',
    description:
      'Show your first profile pin beside your avatar on any hovercard. Updates when you change your pins.',
    price: 2500,
    visibleSinceTime: new Date('2026-12-20T06:35:00+10:30').getTime(),
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'hovercard',
    slot: 'unique',
  },
  {
    id: 'hovercard-golden-follow',
    name: 'Golden Follow Button',
    description: 'Make the Follow button on your hovercard shine gold',
    price: 1500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'hovercard',
    slot: 'unique',
  },
  {
    id: 'custom-no-button',
    name: 'Custom NO Button',
    description: 'Customize your NO button text: BEARISH, GUH, NAH, DUMPU, and more',
    price: 1000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'skin',
    slot: 'button-no',
  },
  // Hats
  {
    id: 'avatar-top-hat',
    name: 'Top Hat',
    description: 'A distinguished top hat for the refined predictor',
    price: 12500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  {
    id: 'avatar-halo',
    name: 'Halo',
    description: 'A golden halo for the most virtuous forecasters',
    price: 100000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'unique',
    filterOverride: 'hats',
    visibleSinceTime: new Date('2026-04-20T19:00:00+09:30').getTime(),
  },
  {
    id: 'avatar-propeller-hat',
    hidden: true,
    name: 'Propeller Hat',
    description: 'A propeller hat for the playful predictor',
    price: 25000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
    animationTypes: ['propeller-spin'],
  },
  {
    id: 'avatar-wizard-hat',
    name: 'Wizard Hat',
    description: 'A mystical wizard hat for the oracle of markets',
    price: 12000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  {
    id: 'avatar-tinfoil-hat',
    name: 'Tinfoil Hat',
    description: 'For the contrarian who knows the truth',
    price: 750,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  {
    id: 'avatar-microphone',
    hidden: true,
    name: 'Microphone',
    description: 'Drop the mic on your predictions',
    price: 2000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  {
    id: 'avatar-jester-hat',
    name: 'Coolfold Jester Hat',
    description: 'A colorful jester hat with jingling bells. By Strutheo, temporarily discounted',
    price: 7500,
    originalPrice: 15000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  {
    id: 'avatar-fedora',
    hidden: true,
    name: 'Bowler Hat',
    description: 'A dapper rounded hat for the distinguished gentleman',
    price: 3500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  {
    id: 'avatar-devil-horns',
    name: 'Devil Horns',
    description: 'Devilish horns for the market manipulator',
    price: 45000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
    visibleSinceTime: new Date('2026-04-20T19:00:00+09:30').getTime(),
  },
  {
    id: 'avatar-angel-wings',
    name: 'Angel Wings',
    description: 'Feathered wings flanking your avatar',
    price: 65000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-border',
    slot: 'unique', // Combines with everything
    filterOverride: 'avatar',
    visibleSinceTime: new Date('2026-04-20T19:00:00+09:30').getTime(),
  },
  {
    id: 'avatar-mana-aura',
    hidden: true,
    name: 'Mana Aura',
    description: 'A mystical purple-blue energy field around your avatar',
    price: 11000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-border',
    slot: 'profile-border',
  },
  {
    id: 'avatar-black-hole',
    hidden: true,
    name: 'Black Hole',
    description: 'A dark swirling void pulling in light around your avatar',
    price: 200000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-border',
    slot: 'profile-border',
  },
  {
    id: 'avatar-fire-item',
    name: 'Flames',
    description: 'Blazing flames on your avatar',
    price: 22000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-accessory',
    slot: 'profile-accessory',
    animationTypes: ['fire-item'],
    requirement: {
      type: 'streak',
      threshold: 100,
      description: 'Reach a 100-day betting streak',
    },
  },
  {
    id: 'avatar-bad-aura',
    name: 'Evil Aura',
    description: 'A menacing crimson glow around your avatar',
    price: 25000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-border',
    slot: 'profile-border',
    visibleSinceTime: new Date('2026-04-20T19:00:00+09:30').getTime(),
  },
  // Avatar Accessories
  {
    id: 'avatar-monocle',
    hidden: true,
    name: 'Monocle',
    description: 'A distinguished monocle for the discerning forecaster',
    price: 3500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-accessory',
    slot: 'profile-accessory',
  },
  {
    id: 'avatar-crystal-ball',
    name: 'Crystal Ball',
    description: 'Gaze into the future with your mystical crystal ball',
    price: 5000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-accessory',
    slot: 'profile-accessory',
    requirement: {
      type: 'seasonsPlatinum',
      threshold: 3,
      description: 'Finish 3 seasons at Platinum or higher',
    },
  },
  {
    id: 'avatar-disguise',
    name: 'Disguise',
    description: 'When you need to hide from creditors',
    price: 10000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-accessory',
    slot: 'profile-accessory',
    requirement: {
      type: 'loan',
      threshold: 100000,
      description: 'Owe at least M$100,000',
    },
  },
  {
    id: 'avatar-thought-yes',
    hidden: true,
    name: 'YES Thought Bubble',
    description: 'Show the world what you are thinking',
    price: 4000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-accessory',
    slot: 'profile-accessory',
  },
  {
    id: 'avatar-thought-no',
    hidden: true,
    name: 'NO Thought Bubble',
    description: 'Let everyone know your stance',
    price: 4000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-accessory',
    slot: 'profile-accessory',
  },
  {
    id: 'avatar-stonks-up',
    hidden: true,
    name: 'Arrow Up',
    description: 'A green up arrow showing your bullish stance',
    price: 4000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-accessory',
    slot: 'profile-accessory',
    requirement: {
      type: 'profit',
      threshold: 100000,
      description: 'Earn M$100k in total profit',
    },
  },
  {
    id: 'avatar-stonks-down',
    hidden: true,
    name: 'Arrow Down',
    description: 'A red down arrow for the bearish predictor',
    price: 4000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-accessory',
    slot: 'profile-accessory',
    requirement: {
      type: 'loss',
      threshold: 100000,
      description: 'Lose M$100k in total (a badge of honor)',
    },
  },
  {
    id: 'avatar-stonks-meme',
    hidden: true,
    name: 'Stonks',
    description: 'The iconic diagonal stonks arrow - for when your portfolio is going to the moon',
    price: 7500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-accessory',
    slot: 'profile-accessory',
    requirement: {
      type: 'profit',
      threshold: 250000,
      description: 'Earn M$250k in total profit',
    },
  },
  // Blue cap — MANA branded cap in blue with style variants
  {
    id: 'avatar-blue-cap',
    name: 'Blue Cap',
    description: 'A sleek blue MANA cap with dark stitch accents',
    price: 2500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  // Team items - mutually exclusive (can only equip one team's items)
  {
    id: 'avatar-team-red-hat',
    name: 'Red Cap',
    description: 'Show your allegiance to Team Red',
    price: 2500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  {
    id: 'avatar-team-green-hat',
    hidden: true,
    name: 'Green Cap',
    description: 'Show your allegiance to Team Green',
    price: 2500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  {
    id: 'avatar-black-cap',
    hidden: true,
    name: 'Black Cap',
    description: 'A sleek black MANA cap with panel seams',
    price: 2500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
  },
  // Achievement-gated hats
  {
    id: 'avatar-bull-horns',
    hidden: true,
    name: 'Bull Horns',
    description: 'Mighty horns for the bullish trader who profits going long YES',
    price: 100000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
    requirement: {
      type: 'yesProfit',
      threshold: 100000,
      description: 'Earn M$100k profit on YES-side positions',
    },
  },
  {
    id: 'avatar-bear-ears',
    hidden: true,
    name: 'Bear Ears',
    description: 'Fluffy ears for the bearish trader who profits going short NO',
    price: 100000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
    requirement: {
      type: 'noProfit',
      threshold: 100000,
      description: 'Earn M$100k profit on NO-side positions',
    },
  },
  {
    id: 'avatar-cat-ears',
    name: 'Cat Ears',
    description:
      'Cute cat ears - dynamic light/dark mode style. Toggle whiskers from the style picker',
    price: 30000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
    visibleSinceTime: new Date('2026-04-20T19:00:00+09:30').getTime(),
  },
  // Seasonal items - only available during their season
  {
    id: 'avatar-santa-hat',
    hidden: true,
    name: 'Santa Hat',
    description: 'A festive Santa hat for the holiday season',
    price: 1500,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
    seasonalAvailability: {
      eventDate: { month: 12, day: 25 }, // Christmas
      daysBuffer: 21, // Dec 4 - Jan 15
    },
  },
  {
    id: 'avatar-bunny-ears',
    hidden: true,
    name: 'Bunny Ears',
    description: 'Adorable bunny ears for spring celebrations',
    price: 2500,
    originalPrice: 10000,
    type: 'permanent-toggleable',
    limit: 'one-time',
    category: 'avatar-overlay',
    slot: 'hat',
    seasonalAvailability: {
      eventDate: { month: 4, day: 1 }, // Early April (Easter-ish)
      daysBuffer: 14, // Mar 18 - Apr 15
    },
  },
  // Special earned items (not purchasable) — hidden from shop listing; past
  // champions who own the entitlement still see them in their inventory.
  {
    id: 'charity-champion-trophy',
    hidden: true,
    name: 'Charity Champion Trophy',
    description: 'Exclusive trophy for the #1 entry holder in the charity giveaway',
    price: 0, // Cannot be purchased
    type: 'earned',
    limit: 'one-time',
    category: 'badge',
    slot: 'badge',
  },
  {
    id: 'former-charity-champion',
    hidden: true,
    name: "Champion's Legacy",
    description:
      'A trophy-themed hovercard background for former and current Charity Champions',
    price: 0, // Cannot be purchased - earned by claiming the trophy
    type: 'earned',
    limit: 'one-time',
    category: 'hovercard',
    slot: 'hovercard-background',
  },
  // Merch items (newest first)
  {
    id: 'merch-wordmark-tshirt',
    name: 'White Wordmark Unisex T-Shirt',
    description:
      'White Manifold wordmark print — pick your colour and size.',
    price: 5000,
    type: 'instant',
    limit: 'one-time',
    category: 'merch',
    slot: 'consumable',
    imageUrl: '/merch/White-wordmark-black-t-shirt-front.png',
    merchImagesByColor: {
      Black: [
        { label: 'Front', url: '/merch/White-wordmark-black-t-shirt-front.png' },
        { label: 'Back', url: '/merch/White-wordmark-black-t-shirt-back.png' },
      ],
      Navy: [
        { label: 'Front', url: '/merch/White-wordmark-navy-t-shirt-front.png' },
        { label: 'Back', url: '/merch/White-wordmark-navy-t-shirt-back.png' },
      ],
    },
    // Bella + Canvas 3001 unisex tee. 4XL / 5XL variants exist on Printful but
    // are intentionally excluded — their wholesale price pushes margin below
    // acceptable at the uniform M$5,000 shelf price.
    variants: [
      { size: 'XS', color: 'Black', printfulSyncVariantId: '69e70ad8bc1045' },
      { size: 'S', color: 'Black', printfulSyncVariantId: '69e70ad8bc1202' },
      { size: 'M', color: 'Black', printfulSyncVariantId: '69e70ad8bc12f9' },
      { size: 'L', color: 'Black', printfulSyncVariantId: '69e70ad8bc13b5' },
      { size: 'XL', color: 'Black', printfulSyncVariantId: '69e70ad8bc1463' },
      { size: '2XL', color: 'Black', printfulSyncVariantId: '69e70ad8bc1517' },
      { size: '3XL', color: 'Black', printfulSyncVariantId: '69e70ad8bc15d1' },
      { size: 'XS', color: 'Navy', printfulSyncVariantId: '69026b379412e7' },
      { size: 'S', color: 'Navy', printfulSyncVariantId: '69026b37941355' },
      { size: 'M', color: 'Navy', printfulSyncVariantId: '69026b379413a7' },
      { size: 'L', color: 'Navy', printfulSyncVariantId: '69026b37941404' },
      { size: 'XL', color: 'Navy', printfulSyncVariantId: '69026b37941459' },
      { size: '2XL', color: 'Navy', printfulSyncVariantId: '69026b379414b6' },
      { size: '3XL', color: 'Navy', printfulSyncVariantId: '69026b37941505' },
    ],
    visibleSinceTime: new Date('2026-04-24T00:15:00+09:30').getTime(),
  },
  {
    id: 'merch-aggc-tshirt',
    name: 'AGGC T-Shirt',
    description: 'Embroidered Manifold logo on front, "Anti Gambling Gambling Club" print on back',
    price: 5000,
    type: 'instant',
    limit: 'one-time',
    category: 'merch',
    slot: 'consumable',
    imageUrl: '/merch/AGGC-back-ghost.png',
    merchImages: [
      { label: 'Front', url: '/merch/AGGC-front-ghost.png' },
      { label: 'Back', url: '/merch/AGGC-back-ghost.png' },
    ],
    defaultImageIndex: 1,
    variants: [
      { size: 'S', printfulSyncVariantId: '69026b955ba991' },
      { size: 'M', printfulSyncVariantId: '69026b955baa12' },
      { size: 'L', printfulSyncVariantId: '69026b955baa92' },
      { size: 'XL', printfulSyncVariantId: '69026b955bab14' },
      { size: '2XL', printfulSyncVariantId: '69026b955bab83' },
      { size: '3XL', printfulSyncVariantId: '69026b955bac08' },
    ],
    visibleSinceTime: new Date('2026-04-24T00:15:00+09:30').getTime(),
  },
  {
    id: 'merch-cap-white-logo',
    name: 'White Logo Cap',
    description: 'Black dad cap with white embroidered Manifold logo',
    price: 3000,
    type: 'instant',
    limit: 'one-time',
    category: 'merch',
    slot: 'consumable',
    imageUrl: '/merch/White-Logo-Cap-Black.png',
    merchImages: [
      { label: 'Front', url: '/merch/White-Logo-Cap-Black.png' },
      { label: 'Angle', url: '/merch/White-Logo-Cap-Black-Tilt.png' },
      { label: 'Back', url: '/merch/White-Logo-Cap-Black-Back.png' },
    ],
    variants: [
      { size: 'One Size', printfulSyncVariantId: '699c7bf5859673' },
    ],
    visibleSinceTime: new Date('2026-04-24T00:15:00+09:30').getTime(),
  },
  {
    id: 'merch-cap-purple-logo',
    name: 'Purple Logo Cap',
    description: 'White dad cap with purple embroidered Manifold logo',
    price: 3000,
    type: 'instant',
    limit: 'one-time',
    category: 'merch',
    slot: 'consumable',
    imageUrl: '/merch/Purple-Logo-Cap-White.png',
    merchImages: [
      { label: 'Front', url: '/merch/Purple-Logo-Cap-White.png' },
      { label: 'Angle', url: '/merch/Purple-Logo-Cap-White-Tilt.png' },
      { label: 'Back', url: '/merch/Purple-Logo-Cap-White-Back.png' },
    ],
    variants: [
      { size: 'One Size', printfulSyncVariantId: '699c786e6c50b2' },
    ],
    visibleSinceTime: new Date('2026-04-24T00:15:00+09:30').getTime(),
  },
]

// Retired products. Deliberately NOT part of the live catalog (SHOP_ITEMS), so
// they are never rendered in the shop, returned by get-shop-items, or sold (the
// generic shop-purchase path resolves via getShopItem, which only searches
// SHOP_ITEMS — a retired id 404s). They are retained ONLY so the admin order
// record and sales stats can resolve historical `shop_orders.item_id` values
// back to names. Do not re-add these to SHOP_ITEMS.
export const RETIRED_SHOP_ITEMS: ShopItem[] = [
  // Manifest tickets — removed from the shop after Manifest 2026.
  {
    id: 'manifest-ticket',
    hidden: true,
    name: 'Manifest 2026 — Early Bird Ticket',
    description:
      'Claim your spot at Manifest 2026 — Lighthaven, Berkeley · June 12–14. You will receive a 100% off early-bird discount code, redeemable on manifest.is. Limited to the first 10 Manifold early-bird claims — more tickets at standard pricing will be added later. Code is single-use and non-transferable; the email on your manifest.is ticket must match your Manifold email.',
    price: 55000,
    type: 'instant',
    limit: 'one-time',
    category: 'ticket',
    slot: 'unique',
    maxStock: 10,
  },
  {
    id: 'manifest-ticket-standard',
    name: 'Manifest 2026 — Standard Ticket',
    description:
      'Discount code for Manifest 2026 — Lighthaven, Berkeley · June 12–14. Code is single-use and non-transferable; the email on your manifest.is ticket must match your Manifold email.',
    price: 67500,
    type: 'instant',
    limit: 'one-time',
    category: 'ticket',
    slot: 'unique',
    maxStock: 0,
  },
]

// Ticket items now live only in the archive — used by the admin record + stats,
// never by the live shop (which has no ticket-rendering code anymore).
export const getTicketItems = (): ShopItem[] =>
  RETIRED_SHOP_ITEMS.filter((item) => item.category === 'ticket')

export const isTicketItem = (item: ShopItem): boolean =>
  item.category === 'ticket'

// Available options for custom button text
export const YES_BUTTON_OPTIONS = [
  'YES',
  'PAMPU',
  'BULLISH',
  'LFG',
  'SEND IT',
  'TO THE MOON',
  'BUY',
  'LONG',
  "WE'RE SO BACK",
] as const

export const NO_BUTTON_OPTIONS = [
  'NO',
  'DUMPU',
  'BEARISH',
  'GUH',
  'NAH',
  'SELL',
  'SHORT',
  'RIP',
  "IT'S SO OVER",
] as const

export type YesButtonOption = (typeof YES_BUTTON_OPTIONS)[number]
export type NoButtonOption = (typeof NO_BUTTON_OPTIONS)[number]

// Crown position options (matches cap style pattern)
// 0: Right (default), 1: Left, 2: Center
export const CROWN_POSITION_OPTIONS = ['Right', 'Left', 'Center'] as const
export type CrownPosition = 0 | 1 | 2

export const getShopItem = (id: string): ShopItem | undefined =>
  SHOP_ITEMS.find((item) => item.id === id)

// Like getShopItem, but also searches retired/archived products. Use ONLY in
// admin/record views (order tables, stats) that need to resolve historical
// item ids to names. Do NOT use in purchase or catalog paths — that would make
// retired products buyable again.
export const getShopItemOrRetired = (id: string): ShopItem | undefined =>
  getShopItem(id) ?? RETIRED_SHOP_ITEMS.find((item) => item.id === id)

export const getMerchItems = (): ShopItem[] =>
  SHOP_ITEMS.filter((item) => item.category === 'merch')

// Every merch id that could appear on a historical order, retired products
// included. Catalog paths want getMerchItems; anything filtering shop_orders
// wants this, or an unshipped order for a discontinued product disappears
// from the queue the moment the product is retired.
export const getMerchItemIds = (): string[] =>
  [...SHOP_ITEMS, ...RETIRED_SHOP_ITEMS]
    .filter((item) => item.category === 'merch')
    .map((item) => item.id)

export const isMerchItem = (item: ShopItem): boolean =>
  item.category === 'merch'

// Helper to check if an entitlement is currently active (not expired, enabled)
export const isEntitlementActive = (entitlement: UserEntitlement): boolean => {
  if (entitlement.expiresTime && entitlement.expiresTime < Date.now()) {
    return false
  }
  if (!entitlement.enabled) {
    return false
  }
  return true
}

// Helper to check if user has an active entitlement for an item
export const hasActiveEntitlement = (
  entitlements: UserEntitlement[] | undefined,
  itemId: string
): boolean => {
  if (!entitlements) return false
  const entitlement = entitlements.find((e) => e.entitlementId === itemId)
  if (!entitlement) return false
  return isEntitlementActive(entitlement)
}

// Helper to check if user has custom YES button with PAMPU selected
export const userHasPampuSkin = (
  entitlements: UserEntitlement[] | undefined
): boolean => {
  return getCustomYesButtonText(entitlements) === 'PAMPU'
}

// Get the user's custom YES button text (if they have the entitlement and it's enabled)
export const getCustomYesButtonText = (
  entitlements: UserEntitlement[] | undefined
): YesButtonOption | null => {
  if (!entitlements) return null

  const customYes = entitlements.find((e) => e.entitlementId === 'pampu-skin')
  if (customYes && isEntitlementActive(customYes)) {
    const selected = customYes.metadata?.selectedText as YesButtonOption | undefined
    return selected ?? 'PAMPU' // Default to PAMPU if no selection
  }

  return null
}

// Get the user's custom NO button text (if they have the entitlement and it's enabled)
export const getCustomNoButtonText = (
  entitlements: UserEntitlement[] | undefined
): NoButtonOption | null => {
  if (!entitlements) return null

  const customNo = entitlements.find((e) => e.entitlementId === 'custom-no-button')
  if (customNo && isEntitlementActive(customNo)) {
    const selected = customNo.metadata?.selectedText as NoButtonOption | undefined
    return selected ?? 'DUMPU' // Default to DUMPU if no selection
  }

  return null
}

// Get the user's crown position/style (0: Right, 1: Center, 2: Left)
export const getCrownPosition = (
  entitlements: UserEntitlement[] | undefined
): CrownPosition => {
  if (!entitlements) return 0 // Default to right

  const crown = entitlements.find((e) => e.entitlementId === 'avatar-crown')
  if (crown && isEntitlementActive(crown)) {
    const style = crown.metadata?.style as number | undefined
    if (style === 1 || style === 2) return style as CrownPosition
  }

  return 0 // Default to right (original position)
}

// Helper to check if user has hovercard glow
export const userHasHovercardGlow = (
  entitlements: UserEntitlement[] | undefined
): boolean => {
  return hasActiveEntitlement(entitlements, 'hovercard-glow')
}

// Helper to check if user has spinning hovercard border
export const userHasHovercardSpinningBorder = (
  entitlements: UserEntitlement[] | undefined
): boolean => {
  return hasActiveEntitlement(entitlements, 'hovercard-spinning-border')
}

// Helper to check if user has royal velvet border
export const userHasHovercardRoyalBorder = (
  entitlements: UserEntitlement[] | undefined
): boolean => {
  return hasActiveEntitlement(entitlements, 'hovercard-royal-border')
}

// Hovercard background types
export type HovercardBackground =
  | 'royalty'
  | 'mana-printer'
  | 'oracle'
  | 'trading-floor'
  | 'champions-legacy'

// Get the active hovercard background if any
export const getActiveHovercardBackground = (
  entitlements: UserEntitlement[] | undefined
): HovercardBackground | null => {
  if (!entitlements) return null
  if (hasActiveEntitlement(entitlements, 'hovercard-royalty')) return 'royalty'
  if (hasActiveEntitlement(entitlements, 'hovercard-mana-printer'))
    return 'mana-printer'
  if (hasActiveEntitlement(entitlements, 'hovercard-oracle')) return 'oracle'
  if (hasActiveEntitlement(entitlements, 'hovercard-trading-floor'))
    return 'trading-floor'
  if (hasActiveEntitlement(entitlements, 'former-charity-champion'))
    return 'champions-legacy'
  return null
}

// Helper to check if user has golden follow button
export const userHasGoldenFollowButton = (
  entitlements: UserEntitlement[] | undefined
): boolean => {
  return hasActiveEntitlement(entitlements, 'hovercard-golden-follow')
}

// Helper to check if user has any supporter tier active
export const userHasSupporterBadge = (
  entitlements: UserEntitlement[] | undefined
): boolean => {
  return (
    hasActiveEntitlement(entitlements, 'supporter-basic') ||
    hasActiveEntitlement(entitlements, 'supporter-plus') ||
    hasActiveEntitlement(entitlements, 'supporter-premium')
  )
}

// All avatar decoration IDs (overlays and borders)
export type AvatarDecorationId =
  | 'avatar-golden-border'
  | 'avatar-crown'
  | 'avatar-graduation-cap'
  | 'avatar-top-hat'
  | 'avatar-halo'
  | 'avatar-propeller-hat'
  | 'avatar-wizard-hat'
  | 'avatar-tinfoil-hat'
  | 'avatar-microphone'
  | 'avatar-jester-hat'
  | 'avatar-fedora'
  | 'avatar-devil-horns'
  | 'avatar-angel-wings'
  | 'avatar-mana-aura'
  | 'avatar-black-hole'
  | 'avatar-fire-item'
  | 'avatar-bad-aura'
  | 'avatar-monocle'
  | 'avatar-crystal-ball'
  | 'avatar-disguise'
  | 'avatar-thought-yes'
  | 'avatar-thought-no'
  | 'avatar-stonks-up'
  | 'avatar-stonks-down'
  | 'avatar-stonks-meme'
  | 'avatar-blue-cap'
  | 'avatar-team-red-hat'
  | 'avatar-team-green-hat'
  | 'avatar-black-cap'
  | 'avatar-bull-horns'
  | 'avatar-bear-ears'
  | 'avatar-cat-ears'
  | 'avatar-santa-hat'
  | 'avatar-bunny-ears'

// Helper to check if user has a specific avatar decoration
export const userHasAvatarDecoration = (
  entitlements: UserEntitlement[] | undefined,
  decorationId: AvatarDecorationId
): boolean => {
  return hasActiveEntitlement(entitlements, decorationId)
}

// Check if user has the halo (unique slot - combines with other hats)
export const userHasHalo = (
  entitlements: UserEntitlement[] | undefined
): boolean => {
  return hasActiveEntitlement(entitlements, 'avatar-halo')
}

// Get the style variant number for the active overlay (stored in entitlement metadata)
export const getOverlayStyle = (
  entitlements: UserEntitlement[] | undefined,
  overlayId: AvatarDecorationId | null
): number => {
  if (!overlayId || !entitlements) return 0
  const ent = entitlements.find(
    (e) => e.entitlementId === overlayId && e.enabled
  )
  return (ent?.metadata?.style as number) ?? 0
}

// Check if user has the crown (unique slot - combines with other hats)
export const userHasCrown = (
  entitlements: UserEntitlement[] | undefined
): boolean => {
  return hasActiveEntitlement(entitlements, 'avatar-crown')
}

// Item IDs that share a slot but are rendered via dedicated code paths and
// therefore shouldn't appear in the generic overlay/accessory iteration.
// Halo and crown render as unique slot items (not 'hat') so they're naturally
// excluded. Fire item has slot 'profile-accessory' but is rendered by its own
// `hasFireItem` check, not by `AvatarAccessory`.
const SPECIAL_RENDERED_DECORATIONS = new Set<string>(['avatar-fire-item'])

/** IDs of items that can occupy the given slot, in catalog order. Filtered
 *  through SPECIAL_RENDERED_DECORATIONS so items with dedicated rendering
 *  paths don't accidentally short-circuit the generic render switch. */
const getDecorationIdsForSlot = (slot: ShopItemSlot): AvatarDecorationId[] =>
  SHOP_ITEMS.filter(
    (item) =>
      item.slot === slot && !SPECIAL_RENDERED_DECORATIONS.has(item.id)
  ).map((item) => item.id as AvatarDecorationId)

// Get the active avatar overlay (hat) if any.
// Halo and crown live in the 'unique' slot, not 'hat', so they're excluded
// automatically — use userHasHalo() / userHasCrown() for those.
export const getActiveAvatarOverlay = (
  entitlements: UserEntitlement[] | undefined
): AvatarDecorationId | null => {
  for (const overlay of getDecorationIdsForSlot('hat')) {
    if (hasActiveEntitlement(entitlements, overlay)) return overlay
  }
  return null
}

// Get the active avatar accessory if any.
export const getActiveAvatarAccessory = (
  entitlements: UserEntitlement[] | undefined
): AvatarDecorationId | null => {
  for (const accessory of getDecorationIdsForSlot('profile-accessory')) {
    if (hasActiveEntitlement(entitlements, accessory)) return accessory
  }
  return null
}

// Check if a seasonal item is currently available for purchase
export const isSeasonalItemAvailable = (item: ShopItem): boolean => {
  if (!item.seasonalAvailability) return true // Non-seasonal items always available

  const { eventDate, daysBuffer } = item.seasonalAvailability
  const now = new Date()
  const currentYear = now.getFullYear()

  // Create event date for current year
  const eventThisYear = new Date(currentYear, eventDate.month - 1, eventDate.day)

  // Check if we're within the buffer range
  const bufferDays = daysBuffer - 1 // 10 means 9 before, 9 after (plus the day itself)
  const startDate = new Date(eventThisYear)
  startDate.setDate(startDate.getDate() - bufferDays)
  const endDate = new Date(eventThisYear)
  endDate.setDate(endDate.getDate() + bufferDays)

  // Also check for events that span year boundaries (e.g., Christmas into January)
  const eventLastYear = new Date(currentYear - 1, eventDate.month - 1, eventDate.day)
  const endDateLastYear = new Date(eventLastYear)
  endDateLastYear.setDate(endDateLastYear.getDate() + bufferDays)

  const eventNextYear = new Date(currentYear + 1, eventDate.month - 1, eventDate.day)
  const startDateNextYear = new Date(eventNextYear)
  startDateNextYear.setDate(startDateNextYear.getDate() - bufferDays)

  return (
    (now >= startDate && now <= endDate) ||
    (now <= endDateLastYear) || // End of last year's event
    (now >= startDateNextYear) // Start of next year's event
  )
}

// Get readable availability text for seasonal items
export const getSeasonalAvailabilityText = (item: ShopItem): string | null => {
  if (!item.seasonalAvailability) return null

  const { eventDate, daysBuffer } = item.seasonalAvailability
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

  if (daysBuffer === 1) {
    return `Only available on ${months[eventDate.month - 1]} ${eventDate.day}`
  }

  const bufferDays = daysBuffer - 1
  const startDate = new Date(2000, eventDate.month - 1, eventDate.day)
  startDate.setDate(startDate.getDate() - bufferDays)
  const endDate = new Date(2000, eventDate.month - 1, eventDate.day)
  endDate.setDate(endDate.getDate() + bufferDays)

  return `Available ${months[startDate.getMonth()]} ${startDate.getDate()} - ${months[endDate.getMonth()]} ${endDate.getDate()}`
}

export const PRINTFUL_API_URL = 'https://api.printful.com'

// Entitlement ID for charity champion trophy
export const CHARITY_CHAMPION_ENTITLEMENT_ID = 'charity-champion-trophy'

// Entitlement ID for former charity champion (permanent, earned on claim)
export const FORMER_CHARITY_CHAMPION_ENTITLEMENT_ID = 'former-charity-champion'

// Helper to check if user has the charity champion trophy
export const userHasCharityChampionTrophy = (
  entitlements: UserEntitlement[] | undefined
): boolean => {
  return hasActiveEntitlement(entitlements, CHARITY_CHAMPION_ENTITLEMENT_ID)
}
