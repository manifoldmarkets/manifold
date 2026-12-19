import { Expo } from 'expo-server-sdk'

import { log } from 'shared/monitoring/log'

let warnedMissingToken = false

// Every Expo push and receipt request carries EXPO_ACCESS_TOKEN, which Expo
// requires once the account's push security setting is on. Without the
// secret, requests go out with no token.
export const createExpoClient = () => {
  const accessToken = process.env.EXPO_ACCESS_TOKEN?.trim()
  if (!accessToken) {
    if (!warnedMissingToken) {
      warnedMissingToken = true
      log.warn(
        'EXPO_ACCESS_TOKEN is not set: push requests go to Expo without an access token.'
      )
    }
    return new Expo()
  }
  return new Expo({ accessToken })
}
