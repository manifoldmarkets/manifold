import clsx from 'clsx'
import { useState } from 'react'
import toast from 'react-hot-toast'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { Group } from 'common/group'
import { isSportsFamily } from 'common/sports-navigation-family'
import {
  SPORTS_DEFAULT_GROUP_ID,
  SportInfo,
  sportPath,
  SportsIndex,
  sportsPathForTopic,
  SportsSubtopic,
} from 'common/sports-schedule'
import { buildArray } from 'common/util/array'
import { unBlockGroup } from 'web/components/topics/topic-dropdown'
import { usePrivateUser } from 'web/hooks/use-user'
import { Tab } from 'web/components/layout/tabs'
import {
  MOD_ACTION_TEXT_CLASS,
  ModActionBadge,
} from 'web/components/moderation/mod-action'
import { useAdminOrMod } from 'web/hooks/use-admin'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import {
  BlockedTopicNotice,
  SportTopicMenu,
  useIsTopicBlocked,
} from './sport-topic-menu'
import { SportTopicPanel } from './sport-topic-panel'
import { SportsLeaderboards } from './sports-leaderboards'
import { useSportsIndex } from './use-sports-index'

/** What a sports page shows: every sport, one sport, or a topic under one. */
export type SportsPageScope = {
  sport: SportInfo | 'all'
  topic?: SportsSubtopic
}

/**
 * What a sports page has from its topic: the Follow / Block menu, a notice
 * for the heading when the visitor blocked it, and the tabs after its own
 * (Leaderboards for everyone, Topic for mods). Nothing until the page knows
 * what it shows. The menu is a bordered button for the header, or styled for
 * the page's toolbar.
 */
export function useSportTopicExtras(
  scope: SportsPageScope | undefined,
  followVariant: 'button' | 'toolbar' = 'button'
): {
  follow: React.ReactNode
  notice: React.ReactNode
  tabs: Tab[]
} {
  const topic = useSportTopic(scope)
  const blocked = useIsTopicBlocked(topic)
  const isMod = useAdminOrMod()
  const { index } = useSportsIndex()
  const family = scope && index ? familyParts(scope, index) : undefined
  // A family's own topic (Basketball) has a board covering the family; the
  // boards are kept per sport and topic, none per family.
  const boardTopic = scope?.topic ?? family?.topic
  const board = boardTopic
    ? `topic-${boardTopic.id}`
    : scope?.sport === 'all'
    ? 'all'
    : scope?.sport.key
  const blockedHere = useBlockedFoldedTopics(family?.folded ?? [])
  return {
    // Keyed by topic: its state is that topic's.
    follow: topic && (
      <SportTopicMenu key={topic.id} topic={topic} variant={followVariant} />
    ),
    notice: (blocked || blockedHere.length > 0) && (
      <span className="flex flex-col gap-1">
        {blocked && <BlockedTopicNotice />}
        {blockedHere.map((t) => (
          <UnblockFolded key={t.slug} topic={t} />
        ))}
      </span>
    ),
    tabs: buildArray<Tab>(
      scope && {
        title: 'Leaderboards',
        queryString: 'leaderboards',
        content: (
          <div className="pt-3">
            {/* Remount per board: its cached board is read on mount. */}
            <SportsLeaderboards
              key={board}
              sport={family?.topic ? 'all' : scope.sport}
              topic={boardTopic}
            />
          </div>
        ),
      },
      isMod &&
        topic && {
          title: 'Topic',
          queryString: 'topic',
          tooltip: 'Only mods see this tab',
          inlineTabIcon: (
            <ModActionBadge className={clsx('ml-1', MOD_ACTION_TEXT_CLASS)} />
          ),
          content: (
            <div className="pt-3">
              <SportTopicPanel key={topic.id} topic={topic} />
            </div>
          ),
        }
    ),
  }
}

/**
 * The topic behind a sports page: Sports on /sports, the sport's main topic
 * on a sport's page, the topic itself on a topic's page. People follow it
 * from the page, and mods edit it there, since its topic page sends them to
 * the sports page. Undefined while it loads, and for a sport with no topic of
 * its own.
 */
export function useSportTopic(
  scope: SportsPageScope | undefined
): Group | undefined {
  const all = scope?.sport === 'all' && !scope.topic
  const slug =
    scope?.topic?.slug ??
    (scope && scope.sport !== 'all' ? scope.sport.slug : undefined)
  // Their own cache slots, so one page's topic never shows on another's.
  const root = useAPIGetter(
    'group/by-id/:id',
    all ? { id: SPORTS_DEFAULT_GROUP_ID } : undefined,
    undefined,
    'sports-topic-all'
  )
  const main = useAPIGetter(
    'group/:slug',
    slug ? { slug } : undefined,
    undefined,
    `sports-topic-${slug ?? ''}`
  )
  if (all)
    return root.data?.id === SPORTS_DEFAULT_GROUP_ID ? root.data : undefined
  return slug && main.data?.slug === slug ? main.data : undefined
}

type Folded = { slug: string; label: string }

/**
 * A family page's own topic in the topic list (Basketball's, Baseball's),
 * and the topics whose URLs open this page without being its topic: the
 * members that have no page (Combat Sports on MMA) and the topics folded into
 * it (Hockey). New navigation only.
 */
function familyParts(
  scope: SportsPageScope,
  index: Pick<SportsIndex, 'sports' | 'topics'>
): { topic?: SportsSubtopic; folded: Folded[] } | undefined {
  if (scope.topic || scope.sport === 'all' || !isSportsBdlEnabled()) return
  const { key, slug } = scope.sport
  if (!isSportsFamily(key)) return
  const here = sportPath(key)
  const opensHere = (t: { id: string; slug: string }) =>
    t.slug !== slug && sportsPathForTopic(t, index) === here
  return {
    topic: index.topics.find((t) => t.slug === slug),
    folded: [
      ...index.sports.flatMap((s) =>
        s.slug && s.key !== key && opensHere({ id: '', slug: s.slug })
          ? [{ slug: s.slug, label: s.label }]
          : []
      ),
      ...index.topics.filter(opensHere).map((t) => ({
        slug: t.slug,
        label: t.label,
      })),
    ],
  }
}

/** The folded topics the visitor blocked: this page is where they unblock them. */
function useBlockedFoldedTopics(folded: Folded[]) {
  const blocked = usePrivateUser()?.blockedGroupSlugs ?? []
  return folded.filter((t) => blocked.includes(t.slug))
}

/** "You blocked Combat Sports. Unblock", for a topic folded into this page. */
function UnblockFolded(props: { topic: Folded }) {
  const { topic } = props
  const [busy, setBusy] = useState(false)
  const unblock = async () => {
    setBusy(true)
    try {
      await unBlockGroup(topic.slug)
      toast(`Unblocked ${topic.label}.`)
    } catch {
      toast.error(`Couldn't unblock ${topic.label}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      You blocked {topic.label}: its markets are hidden here.
      <button
        type="button"
        onClick={unblock}
        disabled={busy}
        className="text-primary-700 font-medium hover:underline disabled:opacity-60"
      >
        Unblock
      </button>
    </span>
  )
}
