import { API } from './api/schema'
import { isExpoPushToken } from './push-token'

const REAL_SHAPES = [
  // What expo-notifications returns on a device: 22 characters in brackets.
  'ExponentPushToken[AbCdEfGhIjKlMnOpQrStUv]',
  'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
  'ExponentPushToken[a1-B2_c3d4e5f6g7h8i9j0]',
  'ExpoPushToken[AbCdEfGhIjKlMnOpQrStUv]',
]

const OTHER_STRINGS = [
  '',
  'delete',
  'abc',
  'my-token',
  'ExponentPushToken',
  'ExponentPushToken[]',
  'ExponentPushToken[abc',
  'ExponentPushTokenabc]',
  'ExponentPushToken[a b]',
  'ExponentPushToken[a]b]',
  'ExponentPushToken[[a]]',
  ' ExponentPushToken[abc]',
  'ExponentPushToken[abc] ',
  'ExponentPushToken[abc]\n',
  'exponentpushtoken[abc]',
  'FakePushToken[abc]',
  // The bare id form Expo's server library also accepts; no app of ours sends it.
  'a1b2c3d4-e5f6-a7b8-c9d0-e1f2a3b4c5d6',
  `ExponentPushToken[${'x'.repeat(201)}]`,
]

describe('isExpoPushToken', () => {
  it.each(REAL_SHAPES)('accepts %s', (token) => {
    expect(isExpoPushToken(token)).toBe(true)
  })

  it.each(OTHER_STRINGS)('rejects %j', (token) => {
    expect(isExpoPushToken(token)).toBe(false)
  })

  it.each([undefined, null, 5, {}, ['ExponentPushToken[abc]']])(
    'rejects a non-string: %j',
    (token) => {
      expect(isExpoPushToken(token)).toBe(false)
    }
  )
})

describe('set-push-token props', () => {
  const props = API['set-push-token'].props

  it.each(REAL_SHAPES)('accept %s', (pushToken) => {
    expect(props.safeParse({ pushToken }).success).toBe(true)
  })

  it.each(OTHER_STRINGS)('reject %j', (pushToken) => {
    expect(props.safeParse({ pushToken }).success).toBe(false)
  })

  it('reject a missing token and extra fields', () => {
    expect(props.safeParse({}).success).toBe(false)
    expect(
      props.safeParse({
        pushToken: REAL_SHAPES[0],
        bonus: true,
      }).success
    ).toBe(false)
  })
})
