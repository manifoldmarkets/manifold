jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  isProd: () => false,
  log: jest.fn(),
}))
jest.mock('shared/update-group-contracts-internal', () => ({
  addGroupToContract: jest.fn(),
  removeGroupFromContract: jest.fn(),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))
jest.mock('shared/create-contract-helpers', () => ({
  generateAntes: jest.fn(),
}))
jest.mock('api/helpers/on-create-market', () => ({}))
jest.mock('shared/helpers/ai-close-date', () => ({}))
jest.mock('shared/helpers/embeddings', () => ({}))
jest.mock('shared/helpers/topic-matching', () => ({}))
jest.mock('shared/supabase/contracts', () => ({}))
jest.mock('shared/websockets/helpers', () => ({}))
jest.mock('shared/tiptap', () => ({}))

import { addOrRemoveTopicFromContract } from 'api/add-topic-to-market'
import { createMarket } from 'api/create-market'
import type { AuthedUser } from 'api/helpers/endpoint'
import type { Contract } from 'common/contract'
import { MOD_IDS } from 'common/envs/constants'
import {
  UNRANKED_GROUP_ID,
  UNSUBSIDIZED_GROUP_ID,
} from 'common/supabase/groups'
import type { Request } from 'express'
import { find } from 'lodash'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import {
  addGroupToContract,
  removeGroupFromContract,
} from 'shared/update-group-contracts-internal'
import { getContract, log } from 'shared/utils'

const market = { id: 'market', creatorId: 'creator' } as Contract
const req = {} as Request
const topic = (id: string, privacy_status = 'curated') => ({
  id,
  name: `${id} topic`,
  slug: id,
  privacy_status,
})
const topics = {
  Unranked: topic(UNRANKED_GROUP_ID),
  Unsubsidized: topic(UNSUBSIDIZED_GROUP_ID),
  curated: topic('curated'),
  public: topic('public', 'public'),
}
const actor = (uid: string, role?: string, kind: 'jwt' | 'key' = 'jwt') => ({
  auth: { uid, creds: { kind } } as AuthedUser,
  role,
})
const actors = {
  creator: actor(market.creatorId),
  'creator who follows': actor(market.creatorId, 'member'),
  follower: actor('other', 'member'),
  moderator: actor('other', 'moderator'),
  stranger: actor('other'),
  'site mod': actor(MOD_IDS[0]),
  'site mod with key': actor(MOD_IDS[0], undefined, 'key'),
}

const multi = jest.fn()
const pg = {
  oneOrNone: jest.fn(),
  one: jest.fn().mockResolvedValue({ count: 1 }),
  tx: jest.fn((run: (tx: { multi: typeof multi }) => Promise<unknown>) =>
    run({ multi })
  ),
}

beforeEach(() => {
  jest.clearAllMocks()
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      pg as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest.mocked(getContract).mockResolvedValue(market)
})

const protectedRemoval =
  'Only a Manifold mod or admin can remove this topic from a question.'
const curatedAddition =
  "Only this topic's admins and moderators can add questions to it."
const publicChange =
  "Only the question creator or the topic's admins and moderators can change this topic."

describe('editing topics', () => {
  type EditCase = [
    keyof typeof actors,
    'add' | 'remove',
    keyof typeof topics,
    string | null
  ]
  it.each<EditCase>([
    ['creator', 'remove', 'Unranked', protectedRemoval],
    ['creator', 'remove', 'Unsubsidized', protectedRemoval],
    ['site mod', 'remove', 'Unranked', null],
    ['site mod', 'remove', 'Unsubsidized', null],
    ['site mod with key', 'remove', 'Unranked', protectedRemoval],
    ['site mod with key', 'remove', 'Unsubsidized', protectedRemoval],
    ['creator', 'add', 'Unranked', null],
    ['creator who follows', 'add', 'curated', curatedAddition],
    ['follower', 'add', 'curated', curatedAddition],
    ['moderator', 'add', 'curated', null],
    ['creator', 'add', 'public', null],
    ['creator', 'remove', 'public', null],
    ['stranger', 'add', 'public', publicChange],
    ['stranger', 'remove', 'public', publicChange],
  ])('%s / %s / %s', async (person, action, name, reason) => {
    const { auth, role } = actors[person]
    const group = topics[name]
    pg.oneOrNone
      .mockResolvedValueOnce(role ? { role } : null)
      .mockResolvedValueOnce(group)
    const remove = action === 'remove'
    const attempt = addOrRemoveTopicFromContract(
      { groupId: group.id, contractId: market.id, remove },
      auth,
      req
    )
    if (reason) {
      await expect(attempt).rejects.toMatchObject({
        code: 403,
        message: reason,
      })
      expect(addGroupToContract).not.toHaveBeenCalled()
      expect(removeGroupFromContract).not.toHaveBeenCalled()
    } else {
      await expect(attempt).resolves.toMatchObject({
        result: { success: true },
      })
      expect(
        remove ? removeGroupFromContract : addGroupToContract
      ).toHaveBeenCalledWith(pg, market, group, auth.uid)
    }
  })
})

describe('creating in a curated topic', () => {
  const group = topics.curated
  const create = (person: keyof typeof actors, groupIds = [group.id]) => {
    const { auth, role } = actors[person]
    groupIds.forEach((id) => {
      const topic = find(topics, { id })
      pg.oneOrNone.mockResolvedValueOnce(
        topic ? { ...topic, member_role: role ?? null } : null
      )
    })
    return createMarket(
      {
        question: 'Will it rain?',
        outcomeType: 'BINARY',
        visibility: 'public',
        liquidityTier: 100,
        closeTime: Date.now() + 86_400_000,
        description: { type: 'doc', content: [] },
        groupIds,
      },
      auth,
      req
    )
  }

  it.each<[keyof typeof actors, string[], (typeof group)[]]>([
    ['follower', [group.id], []],
    ['site mod with key', [group.id], []],
    ['follower', [topics.public.id, group.id], [topics.public]],
  ])(
    'creates for %s and skips the curated topic in %j',
    async (person, groupIds, added) => {
      const user = {
        id: actors[person].auth.uid,
        username: 'alice',
        name: 'Alice',
        balance: 1000,
        created_time: '2025-01-01T00:00:00Z',
      }
      multi.mockResolvedValueOnce([[user], []]).mockResolvedValueOnce([[], []])
      await expect(create(person, groupIds)).resolves.toMatchObject({
        result: { creatorId: user.id },
      })
      expect(multi).toHaveBeenCalledWith(
        expect.stringContaining('insert into contracts')
      )
      expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
      expect(
        jest.mocked(addGroupToContract).mock.calls.map(([, , g]) => g)
      ).toEqual(added)
      expect(log).toHaveBeenCalledWith(expect.stringContaining(group.id))
    }
  )

  it('rejects an unknown topic before creating or charging', async () => {
    await expect(create('follower', ['unknown'])).rejects.toMatchObject({
      code: 404,
    })
    expect(pg.tx).not.toHaveBeenCalled()
    expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
    expect(addGroupToContract).not.toHaveBeenCalled()
  })

  it.each(['moderator', 'site mod'] as const)('accepts %s', async (person) => {
    const user = {
      id: actors[person].auth.uid,
      username: 'alice',
      name: 'Alice',
      balance: 1000,
      created_time: '2025-01-01T00:00:00Z',
    }
    multi.mockResolvedValueOnce([[user], []]).mockResolvedValueOnce([[], []])
    await expect(create(person)).resolves.toMatchObject({
      result: { creatorId: user.id },
    })
    expect(multi).toHaveBeenCalledWith(
      expect.stringContaining('insert into contracts')
    )
    expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
    expect(addGroupToContract).toHaveBeenCalledWith(
      pg,
      expect.objectContaining({ creatorId: user.id }),
      group
    )
  })
})
