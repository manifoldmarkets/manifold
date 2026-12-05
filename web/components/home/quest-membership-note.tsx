import clsx from 'clsx'
import Link from 'next/link'

import {
  EffectiveTier,
  SUPPORTER_TIERS,
  SupporterTier,
  TIER_ORDER,
  getEffectiveBonusMultiplier,
} from 'common/supporter-config'
import { Row } from 'web/components/layout/row'
import { TierBadge } from 'web/components/shop/supporter/tier-badge'
import { linkClass } from 'web/components/widgets/site-link'

// Tells members why their quest rewards are bigger. Renders nothing for free
// accounts, or accounts whose standing cuts their bonuses (BonusStandingNotice
// covers those).
export function QuestMembershipNote(props: {
  tier: EffectiveTier
  className?: string
}) {
  const { tier, className } = props
  if (!isSupporterTier(tier)) return null
  const quest = getEffectiveBonusMultiplier(tier, 'quest')
  const streak = getEffectiveBonusMultiplier(tier, 'streak')
  const reward =
    quest === streak
      ? `${quest}x rewards on these quests`
      : `${quest}x quest rewards and ${streak}x streak rewards`

  return (
    <Row
      className={clsx(className, 'text-ink-700 items-center gap-1.5 text-sm')}
    >
      <TierBadge tier={tier} size="sm" />
      <span>
        Your{' '}
        <Link href="/membership" className={clsx(linkClass, 'underline')}>
          {SUPPORTER_TIERS[tier].name} membership
        </Link>{' '}
        gives you {reward}.
      </span>
    </Row>
  )
}

const isSupporterTier = (tier: EffectiveTier): tier is SupporterTier =>
  (TIER_ORDER as EffectiveTier[]).includes(tier)
