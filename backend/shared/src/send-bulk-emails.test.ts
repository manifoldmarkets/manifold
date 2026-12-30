import { sendBulkEmails } from './emails'
import { log } from './utils'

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

it('logs a refused batch as an error and still sends the next one', async () => {
  fetchMock
    .mockResolvedValueOnce(
      new Response('{"message":"refused u1@example.com"}', { status: 400 })
    )
    .mockResolvedValueOnce(new Response('{"id":"1","message":"Queued."}'))
  jest.mocked(log).mockClear()
  jest.mocked(log.error).mockClear()
  await sendBulkEmails(
    'Subject',
    'template',
    Array.from({ length: 1001 }, (_, i) => [
      `u${i}@example.com`,
      { name: 'User' },
    ])
  )
  // One request per batch: a refused batch is not sent again.
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(log).toHaveBeenCalledTimes(1)
  expect(log.error).toHaveBeenCalledTimes(1)
  expect(jest.mocked(log.error).mock.calls[0]).toEqual([
    'Error sending bulk emails with template: template',
    { error: new Error('400: {"message":"refused <email>"}') },
  ])
})
