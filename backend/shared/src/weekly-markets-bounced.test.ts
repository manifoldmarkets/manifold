const none = jest.fn()
const getPrivateUsersNotSent = jest.fn()
const sendInterestingMarketsEmail = jest.fn()
const getBouncedEmails = jest.fn()

jest.mock('shared/utils', () => ({
  getPrivateUsersNotSent,
  isProd: () => true,
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('shared/emails', () => ({ sendInterestingMarketsEmail }))
jest.mock('shared/mailgun-bounces', () => ({ getBouncedEmails }))
jest.mock('shared/supabase/search-contracts', () => ({
  getForYouSQL: async () => '',
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({ none, map: async () => [] }),
}))
jest.mock('shared/topic-interests', () => ({
  buildUserInterestsCache: async () => undefined,
  userIdsToAverageTopicConversionScores: {},
}))

import { sendWeeklyMarketsEmails } from './weekly-markets-emails'

const users = [
  { id: 'reachable', name: 'A', email: 'a@example.com' },
  { id: 'bounced', name: 'B', email: 'B@Example.com' },
  { id: 'no-address', name: 'C' },
]
const emailed = () =>
  sendInterestingMarketsEmail.mock.calls.map(([, user]) => user.id)
const requeued = () =>
  none.mock.calls
    .filter(([sql]) => sql.includes('weekly_trending_email_sent = false'))
    .flatMap(([, [ids]]) => ids)

describe('the Monday email and bounced addresses', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getPrivateUsersNotSent.mockResolvedValue(users)
    sendInterestingMarketsEmail.mockResolvedValue(true)
  })

  it('skips a bounced address and does not queue it again', async () => {
    getBouncedEmails.mockResolvedValue(new Set(['b@example.com']))
    await sendWeeklyMarketsEmails()
    expect(emailed()).toEqual(['reachable', 'no-address'])
    expect(requeued()).not.toContain('bounced')
  })

  it('emails everyone when the list is empty or unread', async () => {
    getBouncedEmails.mockResolvedValue(new Set())
    await sendWeeklyMarketsEmails()
    expect(emailed()).toEqual(['reachable', 'bounced', 'no-address'])
  })
})
