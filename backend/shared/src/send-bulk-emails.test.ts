jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))

import { sendBulkEmails } from './emails'
import { log } from './utils'

const fetchMock = jest.spyOn(global, 'fetch')
afterAll(() => fetchMock.mockRestore())

it('logs a refused batch as an error and still sends the next one', async () => {
  fetchMock
    .mockResolvedValueOnce(
      new Response('{"message":"refused u1@example.com"}', { status: 400 })
    )
    .mockResolvedValueOnce(new Response('{"id":"1","message":"Queued."}'))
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
