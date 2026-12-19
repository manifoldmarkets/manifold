import { getSubtopics } from 'common/topics'
import { HOUR_MS, MINUTE_MS } from 'common/util/time'
import { uniq } from 'lodash'
import type { HomeTab, HomeTabKey } from './home-types'

export const HOME_FEATURED_COUNT = 3
// Perpetuals stay in their own tab, not Featured, until the perp funding
// change ships. A mod push still features one.
export const HOME_FEATURE_PERPS = false
export const HOME_MOVERS_COUNT = 4
export const HOME_MIN_MOVER_CHANGE = 0.05
export const HOME_CARDS_PER_TAB = 12
export const HOME_MIN_TRADERS_TODAY_FEATURED = 10
export const HOME_MIN_TRADERS_TOTAL_FEATURED = 30
export const HOME_MIN_TRADERS_TOTAL_MOVER = 10
export const HOME_MIN_TRADERS_TODAY_TAB = 3
export const HOME_MIN_TRADERS_TOTAL_TAB = 10
export const HOME_MIN_HOURS_TO_CLOSE = 12
export const HOME_SAME_STORY_SIMILARITY = 0.7
export const HOME_CACHE_MS = 2 * MINUTE_MS
export const HOME_MAX_AGE_MS = HOUR_MS
export const HOME_MAX_PAYLOAD_BYTES = 1_000_000

const numberedNouns =
  'war|album|part|phase|title|act|chapter|season|book|type|class|stage|schedule'
const determiner =
  'the|a|an|my|this|that|his|her|our|your|their|any|each|every|some'
const firstPersonVerbs =
  'am|was|have|had|wrote|write|made|make|bought|took|take|got|get|want|need|think|own|use|love|like|read|joined|started|teach|run|play|watch|attend'

// A determiner distinguishes "the book I wrote" from "Part I get".
const determinedNoun = `(?<![a-z])(?:${determiner})\\s+(?:${numberedNouns})\\s+`
const personalI = `(?<![.])(?:(?<!(?<![a-z])(?:${numberedNouns})\\s+)i(?!-[0-9])|(?<=${determinedNoun})i(?:['’](?:m|ve|ll|d)|\\s+(?:${firstPersonVerbs})))`

// Both engines add word boundaries. Avoid initials, numbered districts,
// Roman numerals and the noun in "the mine" while keeping "is this mine?".
export const HOME_PERSONAL_QUESTION_PATTERN = `(${personalI}|my|me(?!-[0-9])|(?<!the )(?<!a )mine|myself)`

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
