import clsx from 'clsx'
import { getTopMilestone, getTrophyDefinition } from 'common/trophies'
import type { User } from 'common/user'
import Link from 'next/link'
import {
  getProfileShowcase,
  getTrophyShowcaseBadge,
  type ShowcaseBadgeData,
} from 'web/components/trophies/profile-showcase'
import { TrophyBadgeImage } from 'web/components/trophies/trophy-badge-image'
import { TrophyRankRing } from 'web/components/trophies/trophy-rank'
import { Tooltip } from 'web/components/widgets/tooltip'
import { useUserAchievements } from 'web/hooks/use-user-achievements'
import { useUserTrophies } from 'web/hooks/use-user-trophies'

export default function HovercardTrophyPin(props: {
  user?: Pick<User, 'id' | 'username'> | null
  preview?: boolean
}) {
  const { user, preview } = props
  const userId = user?.id
  const { trophies, error: trophyError } = useUserTrophies(userId, 'if-stale')
  // Only Net Worth uses a live stat to choose the art or sort automatic pins.
  // Avoid the expensive achievements query for every other hover.
  const first = getProfileShowcase(trophies).pinnedBadges[0]
  const needsNetWorth =
    trophies?.pins == null
      ? trophies?.claims.some((c) => c.trophyId === 'net-worth')
      : first?.art?.trophyId === 'net-worth'
  const { achievements, error } = useUserAchievements(
    needsNetWorth ? userId : undefined
  )
  if (userId && !trophies && !trophyError) return null
  if (needsNetWorth && !achievements && !error) return null

  const badge = achievements
    ? getProfileShowcase(trophies, achievements).pinnedBadges[0]
    : first
  if (badge) {
    return (
      <TrophyPin
        badge={badge}
        username={preview ? undefined : user?.username}
      />
    )
  }
  if (!preview) return null

  // Only the shop may show an example to someone without a pin.
  const def = getTrophyDefinition('prediction-streak')!
  return (
    <TrophyPin
      badge={getTrophyShowcaseBadge(def, getTopMilestone(def), undefined)}
      example
    />
  )
}

export function TrophyPin(props: {
  badge: ShowcaseBadgeData
  example?: boolean
  username?: string
}) {
  const { badge, example, username } = props
  const label = [
    example && 'Example',
    !badge.detail.startsWith(badge.label) && badge.label,
    badge.detail,
  ]
    .filter(Boolean)
    .join(' · ')
  const art = (
    <span
      role="img"
      aria-label={label}
      className={clsx(
        'relative flex aspect-square w-full items-center justify-center rounded-full drop-shadow-md',
        example && 'flex-col',
        badge.tier === 'gray' && badge.art && 'opacity-70 grayscale'
      )}
    >
      {badge.art ? (
        <TrophyRankRing tier={badge.rankTier} small>
          <TrophyBadgeImage
            trophyId={badge.art.trophyId}
            milestone={badge.art.milestone}
            rankTier={badge.artRankTier}
            className={
              example ? 'h-8 w-8' : badge.rankTier ? 'h-9 w-9' : 'h-full w-full'
            }
            emojiClassName="text-2xl"
          />
        </TrophyRankRing>
      ) : (
        <span aria-hidden className="text-2xl">
          {badge.emoji}
        </span>
      )}
      {example && <span className="text-[10px] leading-3">Example</span>}
    </span>
  )
  // Leave room for the rotated crown, wings and flames. Let Following
  // take its natural width before sizing the art in the remaining gap.
  return (
    <Tooltip
      text={label}
      showOnFocus
      className="ml-3.5 mr-1.5 flex min-w-0 max-w-[2.75rem] flex-1 justify-center"
    >
      {username ? (
        <Link
          href={`/${username}?tab=trophies`}
          prefetch={false}
          className="w-full rounded-full"
          onClick={(event) => event.stopPropagation()}
        >
          {art}
        </Link>
      ) : (
        art
      )}
    </Tooltip>
  )
}
