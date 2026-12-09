jest.mock('expo-server-sdk', () => ({ Expo: jest.fn() }))
jest.mock('shared/monitoring/log', () => ({ log: { warn: jest.fn() } }))

// A fresh module registry per test, so the warn-once flag starts unset.
const load = async () => {
  jest.resetModules()
  const { createExpoClient } = await import('./expo-client')
  const { Expo } = await import('expo-server-sdk')
  const { log } = await import('shared/monitoring/log')
  return {
    createExpoClient,
    Expo: Expo as unknown as jest.Mock,
    warn: log.warn as jest.Mock,
  }
}

const original = process.env.EXPO_ACCESS_TOKEN

afterEach(() => {
  if (original === undefined) delete process.env.EXPO_ACCESS_TOKEN
  else process.env.EXPO_ACCESS_TOKEN = original
})

it('passes the access token to the Expo client', async () => {
  process.env.EXPO_ACCESS_TOKEN = 'expo-token'
  const { createExpoClient, Expo, warn } = await load()

  createExpoClient()

  expect(Expo).toHaveBeenCalledWith({ accessToken: 'expo-token' })
  expect(warn).not.toHaveBeenCalled()
})

it('trims the newline a pasted secret often carries', async () => {
  process.env.EXPO_ACCESS_TOKEN = ' expo-token\n'
  const { createExpoClient, Expo } = await load()

  createExpoClient()

  expect(Expo).toHaveBeenCalledWith({ accessToken: 'expo-token' })
})

it('falls back to no token, warning once, when the secret is missing', async () => {
  delete process.env.EXPO_ACCESS_TOKEN
  const { createExpoClient, Expo, warn } = await load()

  createExpoClient()
  createExpoClient()

  expect(Expo).toHaveBeenCalledTimes(2)
  expect(Expo).toHaveBeenNthCalledWith(1)
  expect(Expo).toHaveBeenNthCalledWith(2)
  expect(warn).toHaveBeenCalledTimes(1)
})

it('treats a blank secret as missing', async () => {
  process.env.EXPO_ACCESS_TOKEN = '   '
  const { createExpoClient, Expo, warn } = await load()

  createExpoClient()

  expect(Expo).toHaveBeenCalledWith()
  expect(warn).toHaveBeenCalledTimes(1)
})
