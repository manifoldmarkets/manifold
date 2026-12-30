const mockSend = jest.fn()
jest.mock('mailgun-js', () => () => ({ messages: () => ({ send: mockSend }) }))
jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
  contractUrl: (c: { slug: string }) => 'https://example.invalid/' + c.slug,
}))
jest.mock('shared/unsubscribe-links', () => ({
  getEmailNotificationDestinations: () => ({
    sendToEmail: true,
    unsubscribeUrl: 'https://example.invalid/unsubscribe?a=1&b=2',
  }),
}))
jest.mock('./trending-email-versions', () => ({ TRENDING_EMAIL_VERSIONS: {} }))

import { Contract } from 'common/contract'
import { EMAIL_TESTS } from 'common/email-tests'
import { PrivateUser } from 'common/user'
import { sendInterestingMarketsEmail } from './emails'
import {
  TRENDING_EMAIL_VERSIONS,
  TrendingEmailVersion,
} from './trending-email-versions'

const contracts = Array.from({ length: 7 }, (_, i) => ({
  question: `Will <b>${i}</b> happen?`,
  slug: `market${i}`,
})) as unknown as Contract[]
const send = (version?: string, count = 7, test?: string) =>
  sendInterestingMarketsEmail(
    'Test User',
    { id: 'user', email: 'user@example.invalid' } as PrivateUser,
    contracts.slice(0, count),
    version,
    test
  )
const versions = TRENDING_EMAIL_VERSIONS as Record<string, TrendingEmailVersion>

beforeEach(() => {
  jest.clearAllMocks()
  mockSend.mockResolvedValue({ id: 'mailgun-1', message: 'Queued.' })
  versions.example = {
    minMarkets: 4,
    render: (markets, unsubscribeUrl, marketLink) => ({
      subject: `${markets.length} markets`,
      html: `<a href="${marketLink(markets[0])}">${unsubscribeUrl}</a>`,
      text: unsubscribeUrl,
    }),
  }
})

it('sends the Mailgun template for the current version', async () => {
  expect(await send()).toBe('sent')
  expect(mockSend.mock.calls[0][0].template).toBe('interesting-markets')
})

it("sends a version from the code, with that version's links", async () => {
  expect(await send('example')).toBe('sent')
  const [message] = mockSend.mock.calls[0]
  expect(message).toMatchObject({
    to: 'user@example.invalid',
    subject: '7 markets',
    text: 'https://example.invalid/unsubscribe?a=1&b=2',
    'o:tag': 'interesting-markets',
    'o:tracking': true,
  })
  expect(message.template).toBeUndefined()
  expect(message.html).toContain(
    'https://example.invalid/market0?c=email-trending&cr=example'
  )
})

it('adds a label for the test and version, only during a test', async () => {
  await send('current')
  await send('current', 7, 'redesign')
  await send('example', 7, 'redesign')
  expect(mockSend.mock.calls.map(([message]) => message['o:tag'])).toEqual([
    'interesting-markets',
    ['interesting-markets', 'redesign-current'],
    ['interesting-markets', 'redesign-example'],
  ])
  expect(mockSend.mock.calls[2][0].html).toContain(
    '?c=email-trending&cr=redesign-example'
  )
})

it('skips someone with too few markets for the version', async () => {
  expect(await send('example', 4)).toBe('sent')
  expect(await send('example', 3)).toBe('skipped')
  expect(mockSend).toHaveBeenCalledTimes(1)
})

it('says it failed when Mailgun refuses it', async () => {
  mockSend.mockRejectedValue(new Error('refused'))
  expect(await send('example')).toBe('failed')
})

it('sends nothing for a version that does not exist', async () => {
  await expect(send('missing')).rejects.toThrow('missing')
  expect(mockSend).not.toHaveBeenCalled()
})

// Checks the real versions and tests, so a test can't name a missing version.
it('has every version that a test uses', () => {
  const real = jest.requireActual('./trending-email-versions')
  const used = EMAIL_TESTS.filter((t) => t.email === 'trending_markets')
    .flatMap((t) => t.versions)
    .filter((v) => v !== 'current')
  expect(Object.keys(real.TRENDING_EMAIL_VERSIONS)).toEqual(
    expect.arrayContaining(used)
  )
})
