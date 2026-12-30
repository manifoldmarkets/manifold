// "Answers on your questions" has an email switch, but the email was never
// sent to a market's creator, whoever had answered.
jest.mock('./send-email', () => ({
  sendTemplateEmail: jest.fn(),
  sendTextEmail: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({ log: jest.fn(), isProd: () => false }))

import { Contract } from 'common/contract'
import { PrivateUser } from 'common/user'
import { getDefaultNotificationPreferences } from 'common/user-notification-preferences'
import { sendNewAnswerEmail } from './emails'
import { sendTemplateEmail } from './send-email'

const contract = {
  id: 'market',
  creatorId: 'creator',
  creatorUsername: 'creator',
  question: 'Which team will win?',
  slug: 'which-team',
} as Contract

const creator = {
  id: 'creator',
  email: 'creator@example.com',
  notificationPreferences: getDefaultNotificationPreferences(),
} as PrivateUser

const send = (to: PrivateUser) =>
  sendNewAnswerEmail(
    'all_answers_on_my_markets',
    to,
    'Sam',
    'The blue team',
    contract
  )

beforeEach(() => jest.mocked(sendTemplateEmail).mockClear())

describe('sendNewAnswerEmail', () => {
  it("emails the market's creator about someone else's answer", async () => {
    await send(creator)
    expect(sendTemplateEmail).toHaveBeenCalledWith(
      'creator@example.com',
      'New answer on Which team will win?',
      'market-answer',
      expect.objectContaining({ name: 'Sam', answer: 'The blue team' }),
      expect.anything()
    )
  })

  it('sends nothing to a creator who turned the email off', async () => {
    await send({
      ...creator,
      notificationPreferences: {
        ...creator.notificationPreferences,
        all_answers_on_my_markets: ['browser'],
      },
    })
    expect(sendTemplateEmail).not.toHaveBeenCalled()
  })
})
