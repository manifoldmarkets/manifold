// Anyone can subscribe to any websocket topic, so a user object sent over one
// is public. Each broadcast that carries a user must drop the admin-only keys,
// even when the object it is handed still has them.
import { ContractComment, PostComment } from 'common/comment'
import { Contract } from 'common/contract'
import { User } from 'common/user'
import { ADMIN_ONLY_USER_KEYS } from 'common/user-admin-notes'
import {
  broadcastNewComment,
  broadcastNewContract,
  broadcastNewPostComment,
  broadcastUpdatedUser,
} from './helpers'
import { broadcast, broadcastMulti } from './server'

jest.mock('./server', () => ({
  broadcast: jest.fn(),
  broadcastMulti: jest.fn(),
}))

// A user object as the old code could build it, admin-only keys included.
const tainted = {
  id: 'user-1',
  name: 'Alice',
  username: 'alice',
  bonusEligibility: 'requires_verification',
  verificationFlagReason: 'suspected alt of @other-user',
  previousBonusEligibility: 'ineligible',
} as unknown as User

const comment = { id: 'comment-1' } as ContractComment
const postComment = { id: 'comment-2' } as PostComment
const contract = { id: 'contract-1', visibility: 'public' } as Contract

const sentPayloads = () => [
  ...jest.mocked(broadcast).mock.calls.map(([, data]) => data),
  ...jest.mocked(broadcastMulti).mock.calls.map(([, data]) => data),
]

const expectOnlyPublicUserSent = () => {
  const payloads = sentPayloads()
  expect(payloads).toHaveLength(1)
  const json = JSON.stringify(payloads)
  for (const key of ADMIN_ONLY_USER_KEYS) expect(json).not.toContain(key)
  expect(json).not.toContain('suspected alt')
  // The public part of the user still goes out.
  expect(json).toContain('"username":"alice"')
  expect(json).toContain('"bonusEligibility":"requires_verification"')
}

beforeEach(() => {
  jest.clearAllMocks()
})

it('broadcastUpdatedUser drops admin-only keys', () => {
  broadcastUpdatedUser(tainted)
  expectOnlyPublicUserSent()
  expect(jest.mocked(broadcast).mock.calls[0][0]).toBe('user/user-1')
})

it('broadcastUpdatedUser passes a partial update through unchanged', () => {
  broadcastUpdatedUser({ id: 'user-1', balance: 5 })
  expect(sentPayloads()).toEqual([{ user: { id: 'user-1', balance: 5 } }])
})

it('broadcastNewComment drops admin-only keys from the creator', () => {
  broadcastNewComment('contract-1', 'public', tainted, comment)
  expectOnlyPublicUserSent()
  expect(jest.mocked(broadcastMulti).mock.calls[0][0]).toEqual([
    'contract/contract-1/new-comment',
    'global',
    'global/new-comment',
  ])
})

it('broadcastNewPostComment drops admin-only keys from the creator', () => {
  broadcastNewPostComment('post-1', 'public', tainted, postComment)
  expectOnlyPublicUserSent()
})

it('broadcastNewContract drops admin-only keys from the creator', () => {
  broadcastNewContract(contract, tainted)
  expectOnlyPublicUserSent()
})

it('does not change the user object it was given', () => {
  broadcastNewComment('contract-1', 'public', tainted, comment)
  expect(tainted).toHaveProperty('verificationFlagReason')
  expect(tainted).toHaveProperty('previousBonusEligibility')
})
