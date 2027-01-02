// A push token as the mobile apps send it. Expo's getExpoPushTokenAsync
// returns `ExponentPushToken[...]`; `ExpoPushToken[...]` is the same token
// under Expo's newer name. These two bracketed forms are the ones accepted
// when a device registers its token.
//
// This checks the shape only. Whether a token belongs to a real device is
// something only Expo's push service can say, when a notification is sent to
// it.
const EXPO_PUSH_TOKEN = /^Expo(?:nent)?PushToken\[[^\s[\]]{1,200}\]$/

export const isExpoPushToken = (token: unknown): token is string =>
  typeof token === 'string' && EXPO_PUSH_TOKEN.test(token)
