import * as express from 'express'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { log } from './monitoring/log'
import { createSchedulerConsoleAuth } from 'scheduler/console-auth'

jest.mock('./monitoring/log', () => ({ log: { error: jest.fn() } }))
beforeEach(() => jest.clearAllMocks())

const realm = 'scheduler.test'
const password = ' 0123456789abcdef '
const jobPath = '/jobs/example/trigger'
const disabledMessage =
  'Scheduler console disabled because SCHEDULER_AUTH_PASSWORD is not set to a usable value.'

function consoleApp(configuredPassword: string | undefined) {
  const app = express()
  app.use(createSchedulerConsoleAuth(configuredPassword, realm))
  app.use(express.json())
  app.get('/', (_req, res) => {
    res.send('status page')
  })
  app.post(jobPath, (req, res) => {
    res.json(req.body)
  })
  return app
}

// Dispatch through Express in memory so these tests never open a listening port.
async function request(
  app: express.Express,
  method: string,
  path: string,
  credentials?: string,
  json?: string
) {
  const req = new IncomingMessage(new Socket())
  req.method = method
  req.url = path
  if (credentials !== undefined) {
    req.headers.authorization =
      'Basic ' + Buffer.from(credentials).toString('base64')
  }
  if (json !== undefined) {
    req.headers['content-type'] = 'application/json'
    req.headers['content-length'] = String(Buffer.byteLength(json))
    req.push(Buffer.from(json))
  }
  req.push(null)

  const res = new ServerResponse(req)
  const body = await new Promise<string>((resolve) => {
    jest.spyOn(res, 'end').mockImplementation((chunk?: unknown) => {
      resolve(String(chunk ?? ''))
      return res
    })
    app(req, res)
  })
  return {
    status: res.statusCode,
    challenge: res.getHeader('WWW-Authenticate'),
    type: res.getHeader('Content-Type'),
    body,
  }
}

describe.each([
  ['GET', '/'],
  ['POST', jobPath],
])('%s %s', (method, path) => {
  describe.each([
    { name: 'missing', value: undefined },
    { name: 'empty', value: '' },
    { name: 'whitespace-only', value: ' '.repeat(16) },
    { name: 'padded but too short', value: ' 0123456789abcde ' },
    { name: 'too few Unicode characters', value: '\u{1f510}'.repeat(8) },
  ])('configured password is $name', ({ value }) => {
    it.each([
      { name: 'no credentials', auth: undefined },
      { name: 'an empty admin password', auth: 'admin:' },
      { name: 'wrong credentials', auth: 'admin:wrong' },
      { name: 'the configured credentials', auth: `admin:${value ?? ''}` },
    ])('returns 503 for $name', async ({ auth }) => {
      const response = await request(consoleApp(value), method, path, auth)
      expect(response).toEqual({
        status: 503,
        challenge: undefined,
        type: 'text/plain; charset=utf-8',
        body: disabledMessage,
      })
    })
  })
})

it('logs once at creation even after multiple requests', async () => {
  const app = consoleApp('short-test-pass')
  const expected = [[`${disabledMessage} Scheduled jobs still run.`]]
  expect(jest.mocked(log.error).mock.calls).toEqual(expected)
  await request(app, 'GET', '/')
  await request(app, 'POST', jobPath, 'admin:')
  expect(jest.mocked(log.error).mock.calls).toEqual(expected)
})

it.each([
  { name: 'missing credentials', credentials: undefined },
  { name: 'wrong password', credentials: 'admin:' + password.trim() },
  { name: 'wrong user', credentials: 'guest:' + password },
])('challenges $name in the configured realm', async ({ credentials }) => {
  const response = await request(consoleApp(password), 'GET', '/', credentials)
  expect(response).toMatchObject({
    status: 401,
    challenge: `Basic realm="${realm}"`,
  })
})

it('passes authenticated requests with the original password and parsed JSON', async () => {
  const app = consoleApp(password)
  const credentials = 'admin:' + password
  expect(await request(app, 'GET', '/', credentials)).toMatchObject({
    status: 200,
    body: 'status page',
  })
  expect(
    await request(app, 'POST', jobPath, credentials, '{"test":true}')
  ).toMatchObject({
    status: 200,
    body: '{"test":true}',
  })
})

it('checks access before parsing malformed JSON', async () => {
  const malformed = (app: express.Express, credentials?: string) =>
    request(app, 'POST', jobPath, credentials, '{')
  expect(await malformed(consoleApp(''), 'admin:')).toMatchObject({
    status: 503,
    challenge: undefined,
  })
  const app = consoleApp(password)
  expect(await malformed(app)).toMatchObject({
    status: 401,
    challenge: `Basic realm="${realm}"`,
  })
  expect(await malformed(app, 'admin:' + password)).toMatchObject({
    status: 400,
  })
})
