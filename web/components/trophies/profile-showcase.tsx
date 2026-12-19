import { useEffect, useState } from 'react'
import clsx from 'clsx'
import { omit, partition, sortBy } from 'lodash'

import {
  DIVISION_NAMES,
  type League,
  type league_user_info,
} from 'common/leagues'
import {
  LEAGUE_SHOWCASE_PIN,
  STARTER_TRADE_STAT_KEYS,
  TROPHY_DEFINITIONS,
  TROPHY_TIER_ORDER,
  TrophyClaim,
  TrophyDefinition,
  TrophyMilestone,
  TrophyStats,
  TrophyTier,
  TrophyRankTier,
  getHeldTrophyTitles,
  countClaimedMilestones,
  getNetWorthStatus,
  formatTrophyValue,
  getHighestClaimedMilestone,
  getMaxShowcasePins,
  getTrophyDisplayStats,
  getTrophyPinId,
  hasRankPinArt,
  isStarterLesson,
  isStarterTrophy,
} from 'common/trophies'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import {
  OPEN_SHOWCASE_PICKER_EVENT,
  ShowcasePickerRequest,
  takeShowcasePickerRequest,
} from 'web/components/trophies/open-showcase-picker'
import { TrophyBadgeImage } from 'web/components/trophies/trophy-badge-image'
import { TROPHY_TIER_STYLES } from './trophy-styles'
import { formatRankValue, TrophyRankRing } from './trophy-rank'
import { Tooltip } from 'web/components/widgets/tooltip'
import {
  useCurrentSeason,
  useLeagueInfo,
  useSeasonCheckedAt,
} from 'web/hooks/use-leagues'
import { useUserAchievements } from 'web/hooks/use-user-achievements'
import {
  refreshUserTrophies,
  setShowcasePins,
  type UserTrophies,
  useUserTrophies,
} from 'web/hooks/use-user-trophies'

// Pinned trophies under a user's name on their profile.
export function ProfileShowcase(props: {
  userId: string
  isOwnProfile: boolean
  className?: string
}) {
  const { userId, isOwnProfile, className } = props

  const { achievements } = useUserAchievements(userId)
  const { trophies } = useUserTrophies(userId)
  const leagueInfo = useLeagueInfo(userId)
  const season = useCurrentSeason()
  const seasonCheckedAt = useSeasonCheckedAt()
  const trophySeason = trophies?.season
  useEffect(() => {
    if (
      trophySeason !== undefined &&
      season !== undefined &&
      trophySeason < season
    ) {
      refreshUserTrophies(userId)
    }
  }, [season, seasonCheckedAt, trophySeason, userId])

  const [showPicker, setShowPicker] = useState(false)
  const [pickerMessage, setPickerMessage] = useState<string | null>(null)
  const [request, setRequest] = useState<ShowcasePickerRequest | null>(null)

  const savedPins = trophies?.pins
  const { badges, pins, pinnedBadges, maxPins } = getProfileShowcase(
    trophies,
    achievements,
    leagueInfo
  )

  const savePins = (next: string[]) => setShowcasePins(userId, next)

  const togglePin = (id: string) => {
    if (pins.includes(id)) {
      savePins(pins.filter((p) => p !== id))
      setPickerMessage(null)
    } else if (pins.length < maxPins) {
      savePins([...pins, id])
      setPickerMessage(null)
    } else {
      setPickerMessage('Unpin a trophy first')
    }
  }

  // "Pin to profile" on a just-claimed trophy card: take the request when it
  // is sent, or on mount if it was sent while this was not mounted.
  useEffect(() => {
    if (!isOwnProfile) return
    const take = () => {
      const next = takeShowcasePickerRequest(userId)
      if (next) setRequest(next)
    }
    take()
    window.addEventListener(OPEN_SHOWCASE_PICKER_EVENT, take)
    return () => window.removeEventListener(OPEN_SHOWCASE_PICKER_EVENT, take)
  }, [isOwnProfile, userId])

  useEffect(() => {
    if (!request || !trophies) return
    setRequest(null)
    setShowPicker(true)
    window.scrollTo({ top: 0, behavior: 'smooth' })
    const { pinId } = request
    if (!pinId) return setPickerMessage(null)
    if (pins.includes(pinId)) {
      // Make an automatic choice the user's own, so a better trophy claimed
      // later doesn't push it out.
      if (savedPins == null) savePins(pins)
      return setPickerMessage(null)
    }
    // Pins the user never chose make way for one they did.
    const base = savedPins == null ? pins.slice(0, maxPins - 1) : pins
    if (base.length >= maxPins) return setPickerMessage('Unpin a trophy first')
    savePins([...base, pinId])
    setPickerMessage(null)
    // Runs once per request, with the state of the render that set it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, trophies])

  // Titles show only on pinned trophies, never as a row of their own
  // (Tod, 17 Dec).
  if (!trophies || (badges.length === 0 && !isOwnProfile)) return null

  return (
    <Col className={className}>
      <Row className="flex-wrap items-center gap-1.5">
        {pinnedBadges.map((b) => (
          <ShowcaseBadge
            key={b.id}
            badge={b}
            onClick={isOwnProfile ? () => setShowPicker(true) : undefined}
          />
        ))}
        {isOwnProfile && pins.length < maxPins && (
          <button
            className="border-ink-300 hover:border-ink-400 rounded-lg border border-dashed px-2 py-1 transition-colors"
            onClick={() => setShowPicker(!showPicker)}
          >
            <span className="text-ink-400 text-xs">+ Pin</span>
          </button>
        )}
      </Row>

      {isOwnProfile && showPicker && (
        <Col className="bg-canvas-0 border-ink-200 mt-2 gap-3 rounded-xl border p-4">
          <Row className="items-center justify-between">
            <span className="text-ink-900 text-sm font-bold">
              Pin a trophy to your profile
            </span>
            <button
              className="text-ink-500 text-xs hover:underline"
              onClick={() => {
                setShowPicker(false)
                setPickerMessage(null)
              }}
            >
              Done
            </button>
          </Row>
          {badges.length === 0 ? (
            <span className="text-ink-500 text-sm">
              Claim a trophy on the Trophies tab to pin it here.
            </span>
          ) : (
            <Col className="gap-2">
              {partition(badges, (b) => !b.starter).map(
                (group, i) =>
                  group.length > 0 && (
                    <Col key={i} className="gap-1.5">
                      {i === 1 && (
                        <span className="text-ink-500 text-xs font-medium">
                          Getting started
                        </span>
                      )}
                      <div className="flex flex-wrap gap-2">
                        {group.map((b) => (
                          <ShowcaseBadge
                            key={b.id}
                            badge={b}
                            size="lg"
                            onClick={() => togglePin(b.id)}
                            selected={pins.includes(b.id)}
                          />
                        ))}
                      </div>
                    </Col>
                  )
              )}
            </Col>
          )}
          {pickerMessage ? (
            <span className="text-sm font-medium text-amber-600">
              {pickerMessage}
            </span>
          ) : (
            <span className="text-ink-500 text-xs">
              Select up to {maxPins}. Click a pinned trophy to remove it.
            </span>
          )}
        </Col>
      )}
    </Col>
  )
}

// ---------------------------------------------------------------------------
// Badges
// ---------------------------------------------------------------------------

type BadgeTier = TrophyTier | 'gray'

export type ShowcaseBadgeData = {
  id: string // the pin id
  label: string
  stat?: string // shown after the label, e.g. "2.3M"
  detail: string // tooltip
  emoji: string
  // A trophy's art, shown instead of the emoji.
  art?: { trophyId: string; milestone: TrophyMilestone }
  tier: BadgeTier
  // A Getting started trophy: easy to earn, so it sorts after the rest.
  starter?: boolean
  rankTier?: TrophyRankTier // the ring
  artRankTier?: TrophyRankTier // the pin art, only at the top milestone
}

const BADGE_TIER_ORDER: BadgeTier[] = [...TROPHY_TIER_ORDER, 'gray']

// The profile and the hovercard must agree on the first visible pin, even
// after a rank change, a league rollover or an unclaim.
export function getProfileShowcase(
  trophies: UserTrophies | undefined,
  achievements?: TrophyStats,
  leagueInfo?: league_user_info | null
) {
  const claims = trophies?.claims ?? []
  const stats = getTrophyDisplayStats(achievements, trophies)
  // Only a tracked owner's starter stats contain actual trade counts.
  const badgeStats =
    trophies?.starter && !trophies.starterTradeStatsUntracked
      ? stats
      : omit(stats, STARTER_TRADE_STAT_KEYS)
  const netWorth = getNetWorthStatus(stats, claims)
  const held = getHeldTrophyTitles(trophies?.ranks ?? [])
  const maxPins = getMaxShowcasePins(countClaimedMilestones(claims))

  const savedPins = trophies?.pins
  const league = trophies?.league
  // Older API responses omit the league. Keep its saved pin editable.
  const leagueBadges = league
    ? getLeagueBadges(league, leagueInfo)
    : league === undefined && savedPins?.includes(LEAGUE_SHOWCASE_PIN)
    ? [LEAGUE_PLACEHOLDER_BADGE]
    : []
  const badges = sortBadges([
    ...getTrophyBadges(badgeStats, claims, held, netWorth),
    ...leagueBadges,
  ])
  const badgeById = new Map(badges.map((b) => [b.id, b]))

  // Saved pins, minus ones that can no longer show.
  // null: never set, so show the best badges. []: the user removed them all.
  const pins =
    savedPins == null
      ? badges.slice(0, maxPins).map((b) => b.id)
      : savedPins.filter((id) => badgeById.has(id)).slice(0, maxPins)
  const pinnedBadges = pins.flatMap((id) => badgeById.get(id) ?? [])
  return { badges, pins, pinnedBadges, maxPins }
}

const BADGE_STYLES = {
  ...TROPHY_TIER_STYLES,
  gray: {
    gradient: 'from-zinc-400 to-zinc-500',
    textColor: 'text-zinc-600 dark:text-zinc-400',
  },
  prismatic: {
    ...TROPHY_TIER_STYLES.prismatic,
    textColor:
      'bg-gradient-to-r from-pink-500 via-cyan-500 to-yellow-500 bg-clip-text text-transparent',
  },
}

// Best first, so an account that never chose pins shows its best. A Getting
// started tier is worth less than its colour says, so those go last.
const sortBadges = (badges: ShowcaseBadgeData[]) =>
  sortBy(badges, [
    (b) => (b.starter ? 1 : 0),
    (b) => BADGE_TIER_ORDER.indexOf(b.tier),
  ])

// A claim unlocks pinning. Net Worth follows the latest snapshot once stats
// load. This can take up to a minute on big accounts or fail. While net worth
// is unknown, show the held title or claimed tier instead of "Best:".
export function getTrophyBadges(
  stats: TrophyStats,
  claims: TrophyClaim[],
  held: ReturnType<typeof getHeldTrophyTitles>,
  netWorth: ReturnType<typeof getNetWorthStatus>
): ShowcaseBadgeData[] {
  return TROPHY_DEFINITIONS.flatMap((def) => {
    const claimed = getHighestClaimedMilestone(def, claims)
    if (!claimed) return []
    const status =
      def.id === 'net-worth' && Number.isFinite(stats.netWorth)
        ? netWorth
        : undefined
    const milestone = status ? status.current ?? status.previousBest : claimed
    if (!milestone) return []
    const stat = stats[def.statKey]
    return [
      getTrophyShowcaseBadge(
        def,
        milestone,
        Number.isFinite(stat) ? stat : undefined,
        held.find((h) => h.definition.id === def.id),
        status
      ),
    ]
  })
}

export function getTrophyShowcaseBadge(
  def: TrophyDefinition,
  milestone: TrophyMilestone,
  stat: number | undefined,
  held?: ReturnType<typeof getHeldTrophyTitles>[number],
  status?: ReturnType<typeof getNetWorthStatus>
): ShowcaseBadgeData {
  // A completed lesson has a name and badge but no meaningful score.
  const displayStat = isStarterLesson(def) ? undefined : stat
  const value =
    displayStat === undefined ? undefined : formatTrophyValue(def, displayStat)
  const historic = status && !status.current
  // A Net Worth pin shows the title only while still at the ranked tier.
  const rank =
    status && status.current?.id !== held?.milestone.id ? undefined : held
  // A claim unlocks the pin; a held title shows the tier its score reached,
  // which can be above the highest claim.
  const shown = rank ? rank.milestone : milestone
  const history = status?.previousBest
    ? `Best: ${status.previousBest.name}`
    : undefined
  const scoreValue = held && !status ? held.value : displayStat
  const score =
    scoreValue === undefined ? undefined : formatRankValue(def, scoreValue)
  // The rank number, visible without hover. A #1 title already says it.
  const rankNumber = rank && rank.tier !== 'crown' ? `#${rank.rank}` : undefined
  return {
    id: getTrophyPinId(def.id),
    label: historic ? `Best: ${milestone.name}` : rank?.title ?? milestone.name,
    // The ring follows the title held tonight, even after Net Worth moves
    // to another tier.
    rankTier: historic ? undefined : held?.tier,
    artRankTier: rank && hasRankPinArt(def, rank.value) ? rank.tier : undefined,
    stat: historic
      ? score
      : [rankNumber, score, history].filter(Boolean).join(' · '),
    detail: held
      ? `${def.label} · #${held.rank}`
      : value === undefined
      ? def.label
      : def.unit === 'months'
      ? `${def.label} · ${value}`
      : `${def.label}: ${value}${
          def.formatPrefix || def.unit === 'league' || def.unit === 'years'
            ? ''
            : ` ${def.unit}`
        }`,
    emoji: shown.emoji,
    art: { trophyId: def.id, milestone: shown },
    tier: historic ? 'gray' : shown.tier,
    starter: isStarterTrophy(def),
  }
}

const LEAGUE_EMOJI: Record<number, string> = {
  0: '\u{1F4A0}',
  1: '\u{1F949}',
  2: '\u{1F948}',
  3: '\u{1F947}',
  4: '\u{2B50}',
  5: '\u{1F48E}',
  6: '\u{1F451}',
}

function leagueTier(division: number): BadgeTier {
  if (division >= 6) return 'prismatic'
  if (division >= 5) return 'gold'
  if (division >= 4) return 'purple'
  if (division >= 3) return 'blue'
  if (division >= 2) return 'green'
  return 'gray'
}

const LEAGUE_PLACEHOLDER_BADGE: ShowcaseBadgeData = {
  id: LEAGUE_SHOWCASE_PIN,
  label: 'League',
  detail: 'Your current league',
  emoji: '\u{1F3C6}',
  tier: 'gray',
}

// The current league, from Silver up.
function getLeagueBadges(
  league: Pick<League, 'season' | 'division'>,
  info: league_user_info | null | undefined
): ShowcaseBadgeData[] {
  if (league.division < 2) return []
  const divName = DIVISION_NAMES[league.division] ?? 'Unknown'
  const rank =
    info?.season === league.season && info.division === league.division
      ? `, rank #${info.rank}`
      : ''
  return [
    {
      id: LEAGUE_SHOWCASE_PIN,
      label: `${divName} S${league.season}`,
      detail: `${divName} division${rank}, season ${league.season}`,
      emoji: LEAGUE_EMOJI[league.division] ?? '\u{1F3C6}',
      tier: leagueTier(league.division),
    },
  ]
}

export function ShowcaseBadge(props: {
  badge: ShowcaseBadgeData
  onClick?: () => void
  selected?: boolean
  size?: 'sm' | 'lg'
  hideStatBelowSm?: boolean
}) {
  const { badge, onClick, selected, size = 'sm', hideStatBelowSm } = props
  const style = BADGE_STYLES[badge.tier]
  const isLarge = size === 'lg'

  const content = (
    <div
      className={clsx(
        'rounded-[5px] bg-gradient-to-br',
        style.gradient,
        badge.art && badge.tier === 'gray' && 'opacity-70 grayscale'
      )}
    >
      <Row
        className={clsx(
          'items-center gap-1.5 rounded-[4px]',
          isLarge ? 'px-3 py-2' : 'px-2 py-1'
        )}
        style={{
          background:
            'linear-gradient(135deg, rgb(var(--color-canvas-0) / 0.88), rgb(var(--color-canvas-0) / 0.94))',
        }}
      >
        {badge.art ? (
          <TrophyRankRing tier={badge.rankTier} small>
            <TrophyBadgeImage
              trophyId={badge.art.trophyId}
              milestone={badge.art.milestone}
              rankTier={badge.artRankTier}
              className={isLarge ? 'h-7 w-7' : 'h-5 w-5'}
              emojiClassName={isLarge ? 'text-lg' : 'text-sm'}
            />
          </TrophyRankRing>
        ) : (
          <span className={isLarge ? 'text-lg' : 'text-sm'} aria-hidden>
            {badge.emoji}
          </span>
        )}
        <span
          className={clsx(
            'font-semibold',
            isLarge ? 'text-sm' : 'text-xs',
            style.textColor
          )}
        >
          {badge.label}
        </span>
        {badge.stat && (
          <span
            className={clsx(
              'text-ink-500 font-normal',
              hideStatBelowSm && 'hidden sm:inline',
              isLarge ? 'text-xs' : 'text-[10px]'
            )}
          >
            {badge.art?.trophyId === 'starter-membership' && '· '}
            {badge.stat}
          </span>
        )}
      </Row>
    </div>
  )

  return (
    <Tooltip text={badge.detail}>
      {onClick ? (
        <button
          className={clsx(
            'relative cursor-pointer rounded-lg border p-[1.5px] transition-all hover:scale-105',
            selected
              ? 'ring-primary-500 ring-2 ring-offset-1'
              : 'border-transparent'
          )}
          onClick={onClick}
          aria-pressed={selected}
        >
          {content}
        </button>
      ) : (
        <div className="relative rounded-lg border border-transparent p-[1.5px]">
          {content}
        </div>
      )}
    </Tooltip>
  )
}
