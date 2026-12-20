import clsx from 'clsx'
import { CheckCircleIcon } from '@heroicons/react/solid'
import { formatMoney } from 'common/util/format'
import {
  SUPPORTER_BENEFITS,
  SUPPORTER_TIERS,
  TIER_ORDER,
  SupporterTier,
} from 'common/supporter-config'
import { TierBadge } from './tier-badge'
import { TIER_ITEMS } from './tier-items'

export type TierSelectorVariant = 'modal' | 'page'

export function TierSelector({
  currentTier,
  selectedTier,
  hoveredTier,
  onSelect,
  onHover,
  onHoverEnd,
  variant = 'page',
}: {
  currentTier: SupporterTier | null
  selectedTier: SupporterTier
  hoveredTier: SupporterTier | null
  onSelect: (tier: SupporterTier) => void
  onHover: (tier: SupporterTier) => void
  onHoverEnd: () => void
  variant?: TierSelectorVariant
}) {
  const activeTier = hoveredTier ?? selectedTier

  return (
    <div className="grid grid-cols-3 gap-2 sm:gap-3">
      {TIER_ORDER.map((tier) => {
        const tierConfig = SUPPORTER_TIERS[tier]
        const item = TIER_ITEMS[tier]
        const isCurrentTier = currentTier === tier
        const isActive = activeTier === tier
        const isSelected = selectedTier === tier
        const badge = isCurrentTier
          ? 'Current'
          : variant === 'page' && tier === 'plus'
          ? 'Popular'
          : null
        return (
          <button
            key={tier}
            type="button"
            aria-pressed={isSelected}
            onClick={() => onSelect(tier)}
            onMouseEnter={() => onHover(tier)}
            onMouseLeave={onHoverEnd}
            className={clsx(
              'relative flex min-w-0 flex-col items-center gap-1 rounded-xl border px-1 pb-3 pt-5 transition-colors focus-visible:outline-offset-2 sm:gap-2 sm:p-5',
              isSelected
                ? [
                    tierConfig.borderColor,
                    tierConfig.bgColor,
                    'shadow-sm',
                    tier === 'basic' && 'ring-1 ring-gray-400',
                    tier === 'plus' && 'ring-1 ring-indigo-400',
                    tier === 'premium' && 'ring-1 ring-amber-400',
                  ]
                : [
                    'bg-canvas-0',
                    isActive ? tierConfig.borderColor : 'border-ink-200',
                  ]
            )}
          >
            {badge && (
              <span
                className={clsx(
                  'absolute -top-2.5 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white',
                  tier === 'basic' && 'bg-gray-600',
                  tier === 'plus' && 'bg-indigo-600',
                  tier === 'premium' && 'bg-amber-700'
                )}
              >
                {badge}
              </span>
            )}
            {isSelected && (
              <CheckCircleIcon
                aria-hidden
                className={clsx(
                  'absolute right-1.5 top-2 h-4 w-4 sm:right-3 sm:top-3 sm:h-5 sm:w-5',
                  tierConfig.textColor
                )}
              />
            )}
            <TierBadge tier={tier} size="lg" />
            <span className="text-sm font-bold sm:text-lg">
              {tierConfig.name}
            </span>
            <span className="text-sm font-semibold tabular-nums sm:text-base">
              {formatMoney(item.price)}
              <span className="text-ink-600 text-xs font-normal">/mo</span>
            </span>
            {variant === 'page' && (
              <span className="text-ink-600 mt-1 text-xs">
                {SUPPORTER_BENEFITS[tier].questMultiplier}× quest rewards
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
