import { sendBulkEmails } from './emails'
import { getUnsubscribeUrl } from './unsubscribe-links'

// The bulk templates put these values straight into their HTML.
jest.mock('shared/supabase/init', () => ({}))
jest.mock('shared/utils', () => ({
  isProd: () => false,
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('./send-email', () => ({}))

const fetchMock = jest.spyOn(global, 'fetch')
beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response('{}'))
})
afterAll(() => fetchMock.mockRestore())

const sent = async (details: { name: string; [key: string]: string }) => {
  await sendBulkEmails('Subject', 'template', [['a@example.com', details]])
  const body = fetchMock.mock.calls[0][1]?.body as URLSearchParams
  return {
    to: body.get('to'),
    variables: JSON.parse(body.get('recipient-variables') as string)[
      'a@example.com'
    ],
  }
}

it('sends ordinary text as it is', async () => {
  const details = {
    name: 'Jo',
    question: 'Will it rain? 50%',
    comment: 'Hé 🎄',
  }
  expect((await sent(details)).variables).toEqual(details)
})

it('escapes what people wrote', async () => {
  const { variables } = await sent({
    name: 'Jo',
    comment: '<a href="https://evil.example">Sign in</a>',
    commentorAvatarUrl: 'https://x.example/a.png" onload="x',
    question: "Tom & Jerry's",
  })
  expect(variables).toEqual({
    name: 'Jo',
    comment: '&lt;a href=&quot;https://evil.example&quot;&gt;Sign in&lt;/a&gt;',
    commentorAvatarUrl: 'https://x.example/a.png&quot; onload=&quot;x',
    question: 'Tom &amp; Jerry&#39;s',
  })
})

it('leaves the name in the address alone', async () => {
  const { to, variables } = await sent({ name: "Zoë O'Neil" })
  expect(to).toBe("Zoë O'Neil <a@example.com>")
  expect(variables.name).toBe('Zoë O&#39;Neil')
})

it('leaves our unsubscribe link alone', async () => {
  const unsubscribeUrl = 'https://example.com/unsubscribe?id=1&type=2&sig=3'
  const { variables } = await sent({ name: 'Jo', unsubscribeUrl })
  expect(variables.unsubscribeUrl).toBe(unsubscribeUrl)
})

describe('one-click unsubscribe', () => {
  const headers = async (...urls: (string | undefined)[]) => {
    await sendBulkEmails(
      'Subject',
      'template',
      urls.map((url, i) => [
        `u${i}@example.com`,
        { name: 'Jo', ...(url !== undefined && { unsubscribeUrl: url }) },
      ])
    )
    const body = fetchMock.mock.calls[0][1]?.body as URLSearchParams
    return [body.get('h:List-Unsubscribe'), body.get('h:List-Unsubscribe-Post')]
  }
  const link = (userId: string) => getUnsubscribeUrl(userId, 'trending_markets')
  beforeEach(() => {
    process.env.UNSUBSCRIBE_SIGNING_KEY = 'test-signing-key'
  })
  afterAll(() => {
    delete process.env.UNSUBSCRIBE_SIGNING_KEY
  })

  it("points the header at each person's own link", async () => {
    expect(await headers(link('a'), link('b'))).toEqual([
      '<%recipient.unsubscribeUrl%>',
      'List-Unsubscribe=One-Click',
    ])
  })

  it('leaves the header out unless every link is signed', async () => {
    expect(await headers(link('a'), undefined)).toEqual([null, null])
    fetchMock.mockClear()
    delete process.env.UNSUBSCRIBE_SIGNING_KEY
    expect(await headers(link('a'))).toEqual([null, null])
  })
})
