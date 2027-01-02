import { Contract } from 'common/contract'
import { PrivateUser, User } from 'common/user'
import { getDefaultNotificationPreferences } from 'common/user-notification-preferences'
import { getUser } from 'shared/utils'
import { sendNewAnswerEmail, sendNewPrivateMarketEmail } from '../emails'
import { createCommentOnContractNotification } from '../notifications/create-new-contract-comment-notif'
import { createNewContractNotification } from '../notifications/create-new-contract-notif'
import { sendTemplateEmail } from '../send-email'

const map = jest.fn()
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({ map, manyOrNone: async () => [] }),
}))
jest.mock('shared/utils', () => ({
  contractUrl: () => 'https://example.com/market',
  getUser: jest.fn(),
  isProd: () => false,
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('shared/social-posts', () => ({}))
jest.mock('shared/supabase/contracts', () => ({
  getUniqueBettorIds: async () => [],
  getUniqueVoterIds: async () => [],
}))
jest.mock('shared/supabase/notifications', () => ({
  bulkInsertNotifications: jest.fn(),
}))
jest.mock('../create-push-notifications', () => ({
  createPushNotifications: jest.fn(),
}))
jest.mock('../send-email', () => ({ sendTemplateEmail: jest.fn() }))

const fetchMock = jest.spyOn(global, 'fetch')
beforeEach(() => {
  jest.clearAllMocks()
  fetchMock.mockImplementation(async () => new Response('{}'))
})
afterAll(() => fetchMock.mockRestore())

// The name, then how it must appear with nothing after it and with
// " on Manifold" after it.
const names = [
  // Ordinary names are sent exactly as before.
  ['Jo Bloggs', 'Jo Bloggs', 'Jo Bloggs on Manifold'],
  ["Zoë O'Neil-李 2", "Zoë O'Neil-李 2", "Zoë O'Neil-李 2 on Manifold"],
  ['Smith, John', '"Smith, John"', '"Smith, John on Manifold"'],
  ['a@b.example,', '"a@b.example,"', '"a@b.example, on Manifold"'],
  ['Jo <a@b.example>', '"Jo <a@b.example>"', '"Jo <a@b.example> on Manifold"'],
  ['Jo "JB" B', '"Jo \\"JB\\" B"', '"Jo \\"JB\\" B on Manifold"'],
  ['Jo", x', '"Jo\\", x"', '"Jo\\", x on Manifold"'],
  ['Jo\\', '"Jo\\\\"', '"Jo\\\\ on Manifold"'],
  ['Jo\r\nBcc: x', '"Jo Bcc: x"', '"Jo Bcc: x on Manifold"'],
  ['Zoë 🎄', '"Zoë 🎄"', '"Zoë 🎄 on Manifold"'],
] as const

describe.each(names)('a user called %j', (name, alone, onManifold) => {
  const author = { id: 'author', name, username: 'author' } as User
  const contract = {
    id: 'market',
    creatorId: 'author',
    creatorName: name,
    creatorUsername: 'author',
    question: 'Question?',
    slug: 'question',
    visibility: 'public',
    outcomeType: 'BINARY',
    mechanism: 'cpmm-1',
    pool: { YES: 100, NO: 100 },
    p: 0.5,
    token: 'MANA',
  } as unknown as Contract
  const reader = {
    id: 'reader',
    name,
    email: 'reader@example.com',
    blockedUserIds: [],
    blockedByUserIds: [],
    notificationPreferences: {
      ...getDefaultNotificationPreferences(),
      comment_on_contract_you_follow: ['email'],
      all_comments_on_watched_markets: ['email'],
      contract_from_followed_user: ['email'],
      all_answers_on_watched_markets: ['email'],
    },
  } as unknown as PrivateUser & { name: string }

  const bulkField = (field: 'from' | 'to') =>
    (fetchMock.mock.calls[0][1]?.body as URLSearchParams).getAll(field)
  const templateFrom = () =>
    jest.mocked(sendTemplateEmail).mock.calls[0][4]?.from

  it('is one name in the To and From of a comment email', async () => {
    map.mockResolvedValueOnce(['reader']).mockResolvedValueOnce([reader])
    await createCommentOnContractNotification(
      'comment',
      author,
      'Hello',
      contract,
      {},
      [],
      false
    )
    expect(bulkField('to')).toEqual([`${alone} <reader@example.com>`])
    expect(bulkField('from')).toEqual([
      `${onManifold} <no-reply@manifold.markets>`,
    ])
  })

  it('is one name in the From of a new market email', async () => {
    map.mockResolvedValueOnce([reader])
    await createNewContractNotification(author, contract, 'key', '', [])
    expect(bulkField('from')).toEqual([
      `${onManifold} <no-reply@manifold.markets>`,
    ])
  })

  it('is one name in the From of a private market email', async () => {
    jest.mocked(getUser).mockResolvedValue({ id: 'reader', name } as User)
    await sendNewPrivateMarketEmail(
      'contract_from_followed_user',
      reader,
      contract,
      'Group'
    )
    expect(templateFrom()).toBe(`${onManifold} <no-reply@manifold.markets>`)
  })

  it('is one name in the From of a new answer email', async () => {
    await sendNewAnswerEmail(
      'all_answers_on_watched_markets',
      reader,
      name,
      'Maybe',
      contract
    )
    expect(templateFrom()).toBe(`${alone} <info@manifold.markets>`)
  })
})
