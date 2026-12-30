import { Contract } from 'common/contract'
import { PrivateUser } from 'common/user'
import { DAY_MS } from 'common/util/time'
import { promptGeminiParsingJson } from 'shared/helpers/gemini'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { sendInterestingMarketsEmail } from './emails'
import { sendTemplateEmail } from './send-email'
import { getEmailMarkets } from './weekly-markets-emails'

jest.mock('shared/helpers/gemini', () => ({
  models: {},
  promptGeminiParsingJson: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/search-contracts', () => ({
  getForYouSQL: jest.fn(),
}))
jest.mock('shared/topic-interests', () => ({}))
jest.mock('common/supabase/contracts', () => ({
  convertContract: (c: Contract) => c,
}))
jest.mock('./send-email', () => ({
  sendTemplateEmail: jest.fn(async () => ({ id: 'sent' })),
}))

const privateUser = {
  id: 'user',
  email: 'user@example.com',
  notificationPreferences: { trending_markets: ['email'], opt_out_all: [] },
} as unknown as PrivateUser

const market = (id: string, question: string, prob = 0.4) =>
  ({
    id,
    question,
    slug: id,
    creatorId: id,
    creatorUsername: 'creator',
    outcomeType: 'BINARY',
    mechanism: 'cpmm-1',
    pool: { YES: 100 * (1 - prob), NO: 100 * prob },
    p: 0.5,
    volume: 1,
    closeTime: Date.now() + 30 * DAY_MS,
    uniqueBettorCount: 50,
  } as unknown as Contract)

const settled = market('settled', 'Will the comet arrive?', 0.99)
const violent = market('violent', 'Will there be a mass shooting?')
const grim = market('grim', 'Will the missing hikers be found alive?')
const good = [
  'Waymo',
  'Bitcoin',
  'Oscars',
  'Knicks',
  'Starship',
  'Tariffs',
].map((name) => market(name, `${name}?`))
const candidates = [violent, settled, grim, ...good]

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    map: async () => candidates,
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
  jest.mocked(promptGeminiParsingJson).mockImplementation(async () => ({
    verdicts: [...good, settled, grim].map(({ id }) => ({
      id,
      sensitive: id === 'grim',
    })),
  }))
})

it('changes nothing while the filters are off', async () => {
  const markets = await getEmailMarkets(privateUser, 6)
  expect(markets).toEqual(candidates)
  await sendInterestingMarketsEmail('Ada Lovelace', privateUser, markets)
  expect(promptGeminiParsingJson).not.toHaveBeenCalled()
  expect(jest.mocked(sendTemplateEmail).mock.calls[0][1]).toBe(
    'Will there be a mass shooting? & 5 more interesting markets on Manifold'
  )
})

it('leaves out settled and sensitive markets when they are on', async () => {
  const markets = await getEmailMarkets(privateUser, 6, true)
  expect(markets).toEqual(good)
  await sendInterestingMarketsEmail('Ada Lovelace', privateUser, markets, true)
  const [, subject, template, data] =
    jest.mocked(sendTemplateEmail).mock.calls[0]
  expect(template).toBe('interesting-markets')
  expect(subject).toBe('Waymo? & 5 more interesting markets on Manifold')
  expect(data.previewText).toBe(good.map((c) => c.question).join(' · '))
})

it('fills gaps rather than dropping the email, and never headlines a sensitive one', async () => {
  const few = [violent, grim, settled, ...good.slice(0, 3)]
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    map: async () => few,
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
  const markets = await getEmailMarkets(privateUser, 6, true)
  expect(markets).toEqual([...good.slice(0, 3), settled, grim, violent])
  await sendInterestingMarketsEmail('Ada', privateUser, markets.reverse(), true)
  const [, subject, , data] = jest.mocked(sendTemplateEmail).mock.calls[0]
  expect(subject).toContain('Will the comet arrive?')
  expect(data.previewText).not.toContain('shooting')
  expect(data.previewText).not.toContain('hikers')
})

it('stops asking the classifier for a while after it fails', async () => {
  jest.mocked(promptGeminiParsingJson).mockRejectedValue(new Error('down'))
  const unseen = market('unseen', 'Will the lighthouse reopen?')
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    map: async () => [violent, unseen, ...good],
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
  const first = await getEmailMarkets(privateUser, 6, true)
  const second = await getEmailMarkets(privateUser, 6, true)
  expect(first).toEqual([unseen, ...good.slice(0, 5)])
  expect(second).toEqual(first)
  expect(promptGeminiParsingJson).toHaveBeenCalledTimes(1)
})
