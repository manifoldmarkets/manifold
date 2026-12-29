// A number or stock market shows a value, not a probability. The emails and
// notifications about one used to say "50%", or name the wrong bet.
const mockPg = { manyOrNone: jest.fn() }
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => mockPg),
}))
jest.mock('shared/supabase/notifications', () => ({
  bulkInsertNotifications: jest.fn(),
}))
jest.mock('./create-push-notifications', () => ({
  createPushNotifications: jest.fn(),
}))
jest.mock('./emails', () => ({
  ...jest.requireActual('./emails'),
  sendBulkEmails: jest.fn(),
}))

import { Bet } from 'common/bet'
import { Contract } from 'common/contract'
import { PrivateUser, User } from 'common/user'
import { getDefaultNotificationPreferences } from 'common/user-notification-preferences'
import { createMarketMovementNotification } from './create-notification'
import { getNewCommentEmail, sendBulkEmails } from './emails'
import { sendUnseenMarketMovementNotifications } from './send-unseen-notifications'

const base = {
  id: 'market',
  creatorId: 'creator',
  creatorName: 'Creator',
  creatorUsername: 'creator',
  question: 'How many people will come?',
  slug: 'how-many',
  mechanism: 'cpmm-1',
  token: 'MANA',
  prob: 0.5,
  p: 0.5,
  pool: { YES: 100, NO: 100 },
}
const numberMarket = {
  ...base,
  outcomeType: 'PSEUDO_NUMERIC',
  min: 0,
  max: 800,
  isLogScale: false,
} as unknown as Contract
const yesNoMarket = { ...base, outcomeType: 'BINARY' } as unknown as Contract

const prefs = getDefaultNotificationPreferences()
const privateUser = {
  id: 'reader',
  email: 'reader@example.com',
  notificationPreferences: { ...prefs, market_movements: ['browser', 'email'] },
  blockedUserIds: [],
  blockedByUserIds: [],
} as unknown as PrivateUser

// Makes the notification, then the email that is built from it.
const movementEmail = async (contract: Contract) => {
  const [notification] = await createMarketMovementNotification([
    {
      id: 'n1',
      contract,
      privateUser,
      beforeProb: 0.25,
      afterProb: 0.5,
      beforeTime: new Date(0),
      afterTime: new Date(1),
    },
  ])
  mockPg.manyOrNone.mockResolvedValue([
    {
      notification,
      private_user: privateUser,
      user_id: 'reader',
      user_name: 'R',
    },
  ])
  await sendUnseenMarketMovementNotifications()
  const [, , emails] = jest.mocked(sendBulkEmails).mock.calls[0]
  return emails[0][1]
}

beforeEach(() => jest.mocked(sendBulkEmails).mockClear())

describe('market movement email', () => {
  it("gives a number market's values", async () => {
    expect(await movementEmail(numberMarket)).toMatchObject({
      question1InitialProb: '200',
      question1Prob: '400',
    })
  })

  it('shows a move between large values', async () => {
    const market = { ...numberMarket, min: 100_000, max: 120_000 } as Contract
    expect(await movementEmail(market)).toMatchObject({
      question1InitialProb: '105k',
      question1Prob: '110k',
    })
  })

  it('still gives percentages for a yes/no market', async () => {
    expect(await movementEmail(yesNoMarket)).toMatchObject({
      question1InitialProb: '25%',
      question1Prob: '50%',
    })
  })
})

describe('comment email', () => {
  const betText = (contract: Contract, outcome: string) =>
    getNewCommentEmail(
      'all_comments_on_my_markets',
      { ...privateUser, notificationPreferences: prefs },
      'Reader',
      { id: 'c', name: 'Commenter' } as User,
      contract,
      'Hello',
      'comment',
      { amount: 50, outcome } as Bet
    )?.[1].betDescription

  it('says which way the commenter bet on a number market', () => {
    expect(betText(numberMarket, 'YES')).toBe('bought M50 of HIGHER')
    expect(betText(numberMarket, 'NO')).toBe('bought M50 of LOWER')
  })

  it('still says YES or NO on a yes/no market', () => {
    expect(betText(yesNoMarket, 'NO')).toBe('bought M50 of NO')
  })
})
