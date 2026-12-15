import { getSubtopics } from 'common/topics'
import { MINUTE_MS } from 'common/util/time'
import { uniq } from 'lodash'
import type { HomeTab, HomeTabKey } from './home-types'

export const HOME_FEATURED_COUNT = 3
export const HOME_MOVERS_COUNT = 4
export const HOME_CARDS_PER_TAB = 12
export const HOME_MIN_TRADERS_TODAY_FEATURED = 10
export const HOME_MIN_TRADERS_TOTAL_FEATURED = 30
export const HOME_MIN_TRADERS_TOTAL_MOVER = 10
export const HOME_MIN_TRADERS_TODAY_TAB = 3
export const HOME_MIN_TRADERS_TOTAL_TAB = 10
export const HOME_MIN_HOURS_TO_CLOSE = 12
export const HOME_SAME_STORY_SIMILARITY = 0.7
export const HOME_CACHE_MS = 2 * MINUTE_MS
export const HOME_MAX_PAYLOAD_BYTES = 420_000

// PostgreSQL and TypeScript add their own word boundaries. A standalone
// Roman numeral I also matches, even in an album title.
export const HOME_PERSONAL_QUESTION_PATTERN =
  "(i|my|me|mine|myself|i'm|i'll|i've)"

// Limit the markets considered before checking topics and other exclusions.
export const HOME_IMPORTANCE_BASE = 3000
export const HOME_MOVER_BASE = 200

// Bound the number of embedding comparisons while leaving room for skipped stories.
export const HOME_CANDIDATES_PER_RANKING = 3 * HOME_CARDS_PER_TAB
export const HOME_REPLAY_ACTIVITY_LIMIT = 500

export const HOME_TABS: Record<
  HomeTabKey,
  Pick<HomeTab, 'label' | 'hubHref'>
> = {
  trending: { label: 'Trending' },
  sports: { label: 'Sports', hubHref: '/sports' },
  ai: { label: 'AI' },
  politics: { label: 'Politics', hubHref: '/election' },
  culture: { label: 'Culture' },
  'tech-science': { label: 'Tech & Science' },
  business: { label: 'Business' },
  perpetuals: { label: 'Perpetuals', hubHref: '/perps' },
}

// Include the default groups even when search hides them in its menu.
const groupIds = (topic: string, include = (_name: string) => true) =>
  uniq(
    getSubtopics(topic).flatMap(([, name, ids]) => (include(name) ? ids : []))
  )

type TopicTabKey = Exclude<HomeTabKey, 'trending' | 'perpetuals'>
export const HOME_TAB_GROUP_IDS: Record<TopicTabKey, string[]> = {
  sports: groupIds('🏟️ Sports'),
  ai: groupIds('💻 Technology', (name) => name === 'AI'),
  politics: groupIds('🗳️ Politics'),
  culture: groupIds('🎬 Culture'),
  'tech-science': groupIds(
    '💻 Technology',
    (name) => name !== 'AI' && name !== 'Crypto'
  ),
  business: uniq([
    ...groupIds('💵 Business'),
    ...groupIds('💻 Technology', (name) => name === 'Crypto'),
  ]),
}
