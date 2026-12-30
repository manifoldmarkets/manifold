import { sendBulkEmails } from './emails'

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

it('labels each batch with its template and tracks it', async () => {
  await sendBulkEmails(
    'Subject',
    'market-comment-bulk',
    Array.from({ length: 1001 }, (_, i) => [
      `u${i}@example.com`,
      { name: 'Jo' },
    ])
  )
  const bodies = fetchMock.mock.calls.map(
    ([, init]) => init?.body as URLSearchParams
  )
  expect(bodies).toHaveLength(2)
  for (const body of bodies) {
    expect(body.getAll('o:tag')).toEqual(['market-comment-bulk'])
    expect(body.get('o:tracking')).toBe('true')
  }
})
