import { ENV_CONFIG } from 'common/envs/constants'
import * as utils from 'shared/utils'

const previous = {
  API_SECRET: process.env.API_SECRET,
  NEXT_PUBLIC_FIREBASE_ENV: process.env.NEXT_PUBLIC_FIREBASE_ENV,
}

afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  jest.restoreAllMocks()
})

it('sends the secret in a header and keeps it out of the address', async () => {
  process.env.API_SECRET = 'test-secret'
  process.env.NEXT_PUBLIC_FIREBASE_ENV = 'PROD'
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response('{}'))
  await utils.revalidateStaticProps('/someone/a-market')
  expect(fetch).toHaveBeenCalledTimes(1)
  const [url, options] = fetch.mock.calls[0]
  expect(url).toBe(
    `https://${ENV_CONFIG.domain}/api/v0/revalidate?pathToRevalidate=/someone/a-market`
  )
  expect(options).toEqual({ headers: { 'x-api-secret': 'test-secret' } })
})
