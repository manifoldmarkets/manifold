import { SUPPORTER_TIERS, type SupporterTier } from 'common/supporter-config'

// The shop previews a tier on hover. Only an explicit choice changes the
// selected tier on the membership page.
export const TIER_STYLES = {
  basic: {
    label: `${SUPPORTER_TIERS.basic.textColor} dark:text-gray-300`,
    selected:
      'border-gray-500 bg-gray-100 shadow-[0_0_8px_rgba(107,114,128,0.5),0_0_16px_rgba(107,114,128,0.3)] dark:bg-gray-800/50',
    preview:
      'border-gray-400 bg-gray-50 shadow-[0_0_8px_rgba(107,114,128,0.4)] dark:bg-gray-900/30',
    frame:
      'from-gray-300 via-gray-200 to-gray-300 dark:from-gray-600 dark:via-gray-500 dark:to-gray-600',
    ownedGlow: 'shadow-[0_0_12px_rgba(107,114,128,0.4)]',
    previewGlow: 'shadow-[0_0_20px_rgba(107,114,128,0.6)]',
  },
  plus: {
    label: `${SUPPORTER_TIERS.plus.textColor} dark:text-indigo-300`,
    selected:
      'animate-glow-indigo border-indigo-500 bg-indigo-100 shadow-[0_0_12px_rgba(99,102,241,0.6),0_0_24px_rgba(99,102,241,0.4)] dark:bg-indigo-900/40',
    preview:
      'border-indigo-400 bg-indigo-50 shadow-[0_0_12px_rgba(99,102,241,0.5)] dark:bg-indigo-950/30',
    frame:
      'from-indigo-300 via-indigo-200 to-indigo-300 dark:from-indigo-800 dark:via-indigo-600 dark:to-indigo-800',
    ownedGlow:
      'animate-glow-indigo-subtle shadow-[0_0_16px_rgba(99,102,241,0.5)]',
    previewGlow: 'animate-glow-indigo shadow-[0_0_24px_rgba(99,102,241,0.7)]',
  },
  premium: {
    label: `${SUPPORTER_TIERS.premium.textColor} dark:text-amber-300`,
    selected:
      'animate-glow-amber border-amber-500 bg-amber-100/80 shadow-[0_0_16px_rgba(245,158,11,0.6),0_0_32px_rgba(245,158,11,0.4)] dark:bg-amber-900/30',
    preview:
      'border-amber-400 bg-amber-50 shadow-[0_0_16px_rgba(245,158,11,0.5)] dark:bg-amber-950/30',
    frame:
      'from-amber-300 via-yellow-200 to-orange-300 dark:from-amber-800 dark:via-yellow-600 dark:to-orange-800',
    ownedGlow:
      'animate-glow-amber-subtle shadow-[0_0_20px_rgba(245,158,11,0.5)]',
    previewGlow: 'animate-glow-amber shadow-[0_0_28px_rgba(245,158,11,0.7)]',
  },
} satisfies Record<
  SupporterTier,
  {
    label: string
    selected: string
    preview: string
    frame: string
    ownedGlow: string
    previewGlow: string
  }
>
