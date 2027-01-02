import { ENV_CONFIG, MOD_IDS } from './envs/constants'
import { UNRANKED_GROUP_ID, UNSUBSIDIZED_GROUP_ID } from './supabase/groups'
import {
  canChangeMarketTopic,
  getMarketTopicChangeError,
  getMarketTopicErrorFromFacts,
  MOD_REMOVED_TOPIC_IDS,
} from './topic-permissions'

const SITE_MOD = MOD_IDS[0]
const SITE_ADMIN = ENV_CONFIG.adminIds[0]
const CREATOR = 'market-creator'
const OTHER = 'another-user'

const contract = { creatorId: CREATOR }

const TOPICS = {
  public: { id: 'public-topic', privacy_status: 'public' },
  curated: { id: 'curated-topic', privacy_status: 'curated' },
  // A value older topics still carry. It is not a restriction on tagging.
  private: { id: 'private-topic', privacy_status: 'private' },
  unranked: { id: UNRANKED_GROUP_ID, privacy_status: 'curated' },
  unsubsidized: { id: UNSUBSIDIZED_GROUP_ID, privacy_status: 'curated' },
} as const
type TopicKind = keyof typeof TOPICS

// Who is asking, on a market made by CREATOR.
const PEOPLE = {
  'site admin': { userId: SITE_ADMIN },
  'site mod': { userId: SITE_MOD },
  'market creator': { userId: CREATOR },
  'market creator who follows the topic': { userId: CREATOR, role: 'member' },
  'market creator who moderates the topic': {
    userId: CREATOR,
    role: 'moderator',
  },
  'topic admin': { userId: OTHER, role: 'admin' },
  'topic moderator': { userId: OTHER, role: 'moderator' },
  'topic follower': { userId: OTHER, role: 'member' },
  stranger: { userId: OTHER },
} as const
type Person = keyof typeof PEOPLE

// Each cell is add/remove.
const YY = { add: true, remove: true }
const YN = { add: true, remove: false }
const NY = { add: false, remove: true }
const NN = { add: false, remove: false }
// prettier-ignore
const EXPECTED: {
  [person in Person]: { [topic in TopicKind]: { add: boolean; remove: boolean } }
} = {
  'site admin': { public: YY, curated: YY, private: YY, unranked: YY, unsubsidized: YY },
  'site mod': { public: YY, curated: YY, private: YY, unranked: YY, unsubsidized: YY },
  'market creator': { public: YY, curated: NY, private: YY, unranked: YN, unsubsidized: YN },
  'market creator who follows the topic': { public: YY, curated: NY, private: YY, unranked: YN, unsubsidized: YN },
  'market creator who moderates the topic': { public: YY, curated: YY, private: YY, unranked: YN, unsubsidized: YN },
  'topic admin': { public: YY, curated: YY, private: YY, unranked: YN, unsubsidized: YN },
  'topic moderator': { public: YY, curated: YY, private: YY, unranked: YN, unsubsidized: YN },
  'topic follower': { public: NN, curated: NN, private: NN, unranked: NN, unsubsidized: NN },
  stranger: { public: NN, curated: NN, private: NN, unranked: NN, unsubsidized: NN },
}

// What the rule was before this change, for the cells that changed. Nothing
// became more permissive.
// prettier-ignore
const BEFORE: {
  [person in Person]?: { [topic in TopicKind]?: { add: boolean; remove: boolean } }
} = {
  'market creator': { curated: YY, unranked: YY, unsubsidized: YY },
  'market creator who follows the topic': { curated: YY, unranked: YY, unsubsidized: YY },
  'market creator who moderates the topic': { unranked: YY, unsubsidized: YY },
  'topic admin': { unranked: YY, unsubsidized: YY },
  'topic moderator': { unranked: YY, unsubsidized: YY },
  'topic follower': { curated: YY, unranked: YY, unsubsidized: YY },
}

const people = Object.keys(PEOPLE) as Person[]
const topics = Object.keys(TOPICS) as TopicKind[]
const cases = people.flatMap((person) =>
  topics.flatMap((topic) =>
    (['add', 'remove'] as const).map(
      (action) =>
        [person, action, topic, EXPECTED[person][topic][action]] as const
    )
  )
)

test('the test accounts are what they claim to be', () => {
  expect(SITE_MOD).toBeTruthy()
  expect(SITE_ADMIN).toBeTruthy()
  for (const uid of [CREATOR, OTHER]) {
    expect(MOD_IDS).not.toContain(uid)
    expect(ENV_CONFIG.adminIds).not.toContain(uid)
  }
  expect(cases).toHaveLength(9 * 5 * 2)
  expect(MOD_REMOVED_TOPIC_IDS).toEqual([
    UNRANKED_GROUP_ID,
    UNSUBSIDIZED_GROUP_ID,
  ])
})

describe('changing the topics of an existing market', () => {
  test.each(cases)(
    '%s, %s %s topic -> %s',
    (person, action, topic, allowed) => {
      const change = {
        action,
        group: TOPICS[topic],
        contract,
        ...PEOPLE[person],
      }
      expect(canChangeMarketTopic(change)).toBe(allowed)
      // The error text and the yes/no answer always agree.
      const error = getMarketTopicChangeError(change)
      if (allowed) expect(error).toBeUndefined()
      else expect(error).toEqual(expect.any(String))
    }
  )

  test('compared with the old rule, cells were only ever taken away', () => {
    for (const person of people)
      for (const topic of topics) {
        const before = BEFORE[person]?.[topic] ?? EXPECTED[person][topic]
        const after = EXPECTED[person][topic]
        expect([person, topic, after.add && !before.add]).toEqual([
          person,
          topic,
          false,
        ])
        expect([person, topic, after.remove && !before.remove]).toEqual([
          person,
          topic,
          false,
        ])
      }
  })
})

describe('Unranked and Unsubsidized', () => {
  const unranked = TOPICS.unranked

  test('the market creator cannot take Unranked off, whatever the topic settings or their role', () => {
    for (const privacy_status of ['public', 'curated', null])
      for (const role of [undefined, null, 'member', 'moderator', 'admin'])
        expect(
          canChangeMarketTopic({
            action: 'remove',
            userId: CREATOR,
            group: { id: unranked.id, privacy_status },
            contract,
            role,
          })
        ).toBe(false)
  })

  test('a site mod or admin without staff powers is judged like anyone else', () => {
    // An API-key caller: the site role grants nothing, the role in the topic
    // and their own markets still count.
    for (const userId of [SITE_MOD, SITE_ADMIN]) {
      const asStaff = { userId, group: unranked, contract }
      expect(canChangeMarketTopic({ ...asStaff, action: 'remove' })).toBe(true)
      expect(
        canChangeMarketTopic({
          ...asStaff,
          action: 'remove',
          staffPowers: false,
        })
      ).toBe(false)
      expect(
        canChangeMarketTopic({ ...asStaff, action: 'add', staffPowers: false })
      ).toBe(false)
      // Their role in the topic still lets them apply it.
      expect(
        canChangeMarketTopic({
          ...asStaff,
          action: 'add',
          role: 'moderator',
          staffPowers: false,
        })
      ).toBe(true)
      // And their own market is still theirs.
      expect(
        canChangeMarketTopic({
          userId,
          group: TOPICS.public,
          contract: { creatorId: userId },
          action: 'add',
          staffPowers: false,
        })
      ).toBe(true)
      expect(
        canChangeMarketTopic({
          userId,
          group: TOPICS.public,
          contract,
          action: 'add',
          staffPowers: false,
        })
      ).toBe(false)
    }
  })

  test('the refusal says who can', () => {
    expect(
      getMarketTopicChangeError({
        action: 'remove',
        userId: CREATOR,
        group: unranked,
        contract,
      })
    ).toMatch(/mod or admin/)
  })

  test("the topic's admins and moderators can still apply it to someone else's market", () => {
    for (const group of [TOPICS.unranked, TOPICS.unsubsidized])
      for (const role of ['moderator', 'admin']) {
        const change = { userId: OTHER, group, contract, role }
        expect(canChangeMarketTopic({ ...change, action: 'add' })).toBe(true)
        // Applying it is delegated; lifting it is not.
        expect(canChangeMarketTopic({ ...change, action: 'remove' })).toBe(
          false
        )
      }
  })

  test('a follower or a stranger cannot apply it to a market that is not theirs', () => {
    for (const role of [undefined, null, 'member'])
      expect(
        canChangeMarketTopic({
          action: 'add',
          userId: OTHER,
          group: unranked,
          contract,
          role,
        })
      ).toBe(false)
  })
})

describe('a curated topic', () => {
  test('following it gives no right to tag any market, own or not', () => {
    for (const userId of [CREATOR, OTHER])
      for (const role of ['member', 'Member', 'follower', ''])
        expect(
          canChangeMarketTopic({
            action: 'add',
            userId,
            group: TOPICS.curated,
            contract,
            role,
          })
        ).toBe(false)
  })

  test('only the exact admin and moderator roles count', () => {
    for (const role of ['Admin', 'MODERATOR', 'admin ', 'owner'])
      expect(
        canChangeMarketTopic({
          action: 'add',
          userId: OTHER,
          group: TOPICS.curated,
          contract,
          role,
        })
      ).toBe(false)
  })

  test('the refusal names the topic admins and moderators', () => {
    expect(
      getMarketTopicChangeError({
        action: 'add',
        userId: CREATOR,
        group: TOPICS.curated,
        contract,
      })
    ).toMatch(/admins and moderators/)
  })
})

describe('creating a new market (no contract yet)', () => {
  const create = (
    userId: string,
    group: { id: string; privacy_status: string | null },
    role?: string | null
  ) => canChangeMarketTopic({ action: 'add', userId, group, role })

  test('anyone can create in a public topic', () => {
    expect(create(OTHER, TOPICS.public)).toBe(true)
    expect(create(OTHER, TOPICS.public, 'member')).toBe(true)
    expect(create(OTHER, TOPICS.private)).toBe(true)
  })

  test('a curated topic needs a topic admin or moderator, or a site mod or admin', () => {
    expect(create(OTHER, TOPICS.curated)).toBe(false)
    expect(create(OTHER, TOPICS.curated, null)).toBe(false)
    expect(create(OTHER, TOPICS.curated, 'member')).toBe(false)
    expect(create(OTHER, TOPICS.curated, 'moderator')).toBe(true)
    expect(create(OTHER, TOPICS.curated, 'admin')).toBe(true)
    expect(create(SITE_MOD, TOPICS.curated)).toBe(true)
    expect(create(SITE_ADMIN, TOPICS.curated)).toBe(true)
  })

  test('a creator can start their own market as unranked or unsubsidized', () => {
    expect(create(OTHER, TOPICS.unranked)).toBe(true)
    expect(create(OTHER, TOPICS.unsubsidized)).toBe(true)
  })
})

test('only "curated" is restricted: other stored privacy values act as public', () => {
  for (const privacy_status of ['public', 'secret', 'private', '', null]) {
    const group = { id: 'some-topic', privacy_status }
    for (const action of ['add', 'remove'] as const) {
      expect(
        canChangeMarketTopic({ action, userId: CREATOR, group, contract })
      ).toBe(true)
      expect(
        canChangeMarketTopic({ action, userId: OTHER, group, contract })
      ).toBe(false)
    }
  }
})

describe('the rule on resolved facts (what the web asks)', () => {
  test('agrees with the rule on ids for every case in the matrix', () => {
    for (const [person, action, topic, allowed] of cases) {
      const { userId, ...rest } = { role: undefined, ...PEOPLE[person] }
      const error = getMarketTopicErrorFromFacts({
        action,
        group: TOPICS[topic],
        role: rest.role,
        isSiteStaff: userId === SITE_MOD || userId === SITE_ADMIN,
        isMarketCreator: userId === CREATOR,
      })
      expect([person, action, topic, error === undefined]).toEqual([
        person,
        action,
        topic,
        allowed,
      ])
    }
  })

  test('without site powers, a site mod is judged like anyone else', () => {
    const asStaff = { isSiteStaff: true, isMarketCreator: false }
    const asUser = { isSiteStaff: false, isMarketCreator: false }
    const addCurated = { action: 'add' as const, group: TOPICS.curated }
    expect(
      getMarketTopicErrorFromFacts({ ...addCurated, ...asStaff })
    ).toBeUndefined()
    expect(getMarketTopicErrorFromFacts({ ...addCurated, ...asUser })).toEqual(
      expect.any(String)
    )
    expect(
      getMarketTopicErrorFromFacts({ ...addCurated, ...asUser, role: 'admin' })
    ).toBeUndefined()
  })
})
