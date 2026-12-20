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
import { TIER_STYLES } from './tier-styles'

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
  return (
    <div className="grid grid-cols-3 gap-2 sm:gap-3">
      {TIER_ORDER.map((tier) => {
        const tierConfig = SUPPORTER_TIERS[tier]
        const item = TIER_ITEMS[tier]
        const isCurrentTier = currentTier === tier
        const isHovered = hoveredTier === tier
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
              'relative flex min-w-0 flex-col items-center gap-1 rounded-xl border-2 px-1 pb-3 pt-5 transition-all duration-200 focus-visible:outline-offset-2 motion-reduce:!animate-none sm:gap-2 sm:p-5',
              isSelected
                ? TIER_STYLES[tier].selected
                : isHovered
                ? TIER_STYLES[tier].preview
                : 'border-ink-200 bg-canvas-0'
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
                  'absolute right-1 top-1.5 h-3.5 w-3.5 sm:right-3 sm:top-3 sm:h-5 sm:w-5',
                  TIER_STYLES[tier].label
                )}
              />
            )}
            <span
              className={clsx(
                'flex items-center gap-1 whitespace-nowrap text-xs font-bold min-[360px]:text-sm sm:gap-1.5 sm:text-lg',
                TIER_STYLES[tier].label
              )}
            >
              <TierBadge
                tier={tier}
                size="sm"
                animate={isSelected || isHovered}
              />
              {tierConfig.name}
            </span>
            <span className="text-ink-600 text-xs font-medium tabular-nums min-[360px]:text-sm sm:text-base">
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
