// The logs say which email was sent, never who it went to.
const mockSend = jest.fn()
jest.mock('mailgun-js', () => () => ({ messages: () => ({ send: mockSend }) }))
jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
  isProd: () => true,
  getPrivateUsersNotSent: async () =>
    ['user1', 'user2'].map((id) => ({
      id,
      name: id,
      email: `${id}@example.com`,
      createdTime: 0,
      weeklyTraders: 0,
      currentBettingStreak: 0,
    })),
}))
jest.mock('shared/emails', () => ({
  formatMoneyEmail: String,
  getWeeklyPortfolioUpdateEmail: (_name: string, user: { email: string }) => [
    user.email,
    { name: 'User' },
  ],
  sendBulkEmails: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseClient: jest.fn(),
  createSupabaseDirectClient: () => ({
    none: jest.fn(),
    // Each user made a market this week, so each gets the email.
    map: async (_query: string, _values: unknown, f: (row: unknown) => void) =>
      ['user1', 'user2'].forEach((id) =>
        f({ creator_id: id, user_id: id, content_owner_id: id, count: 1 })
      ),
  }),
}))
jest.mock('shared/supabase/contracts', () => ({
  getContractsDirect: async () => [],
}))
jest.mock('common/supabase/contract-metrics', () => ({
  getUsersContractMetricsOrderedByProfit: async () => ({
    user1: [],
    user2: [],
  }),
}))

import { sendBulkEmails } from './emails'
import { sendTemplateEmail, sendTextEmail } from './send-email'
import { getUnsubscribeUrl } from './unsubscribe-links'
import { log } from './utils'
import { sendPortfolioUpdateEmailsToAllUsers } from './weekly-portfolio-emails'

const logged = () =>
  JSON.stringify([
    jest.mocked(log).mock.calls,
    jest.mocked(log.error).mock.calls,
  ])

beforeEach(() => {
  jest.clearAllMocks()
  mockSend.mockResolvedValue({ id: 'mailgun-1', message: 'Queued.' })
})

it('a template email logs its template and the id Mailgun gave it', async () => {
  await sendTemplateEmail('ada@example.com', 'Ada replied', 'new-comment', {})
  expect(mockSend.mock.calls[0][0].to).toBe('ada@example.com')
  expect(log).toHaveBeenCalledWith('Sent template email new-comment', {
    mailgunId: 'mailgun-1',
  })
  expect(logged()).not.toMatch(/ada/i)
})

it('a template email with a signed link offers one-click unsubscribe', async () => {
  process.env.UNSUBSCRIBE_SIGNING_KEY = 'test-signing-key'
  const unsubscribeUrl = getUnsubscribeUrl('ada', 'trending_markets')
  delete process.env.UNSUBSCRIBE_SIGNING_KEY
  const send = async (url: string) => {
    mockSend.mockClear()
    await sendTemplateEmail('ada@example.com', 'Hi', 'template', {
      unsubscribeUrl: url,
    })
    return mockSend.mock.calls[0][0]
  }
  expect(await send(unsubscribeUrl)).toMatchObject({
    'h:List-Unsubscribe': `<${unsubscribeUrl}>`,
    'h:List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  })
  // Market close emails have no link, and an unsigned one is a settings page.
  for (const url of ['', getUnsubscribeUrl('ada', 'trending_markets')]) {
    expect(await send(url)).not.toHaveProperty('h:List-Unsubscribe')
  }
})

it('a text email logs its subject and the id Mailgun gave it', async () => {
  await sendTextEmail('ada@example.com', 'Your signup bonus', 'Hi Ada')
  expect(mockSend.mock.calls[0][0].to).toBe('ada@example.com')
  expect(log).toHaveBeenCalledWith(
    'Sent text email with subject Your signup bonus',
    { mailgunId: 'mailgun-1' }
  )
  expect(logged()).not.toMatch(/ada/i)
})

it('the weekly portfolio job logs how many emails it sent', async () => {
  await sendPortfolioUpdateEmailsToAllUsers()
  expect(jest.mocked(sendBulkEmails).mock.calls[0][2]).toHaveLength(2)
  expect(log).toHaveBeenCalledWith('Portfolio emails sent: 2')
  expect(logged()).not.toContain('@')
})
