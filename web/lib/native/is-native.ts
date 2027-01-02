import {
  IS_NATIVE_KEY,
  NATIVE_INFO_LOCAL_KEYS,
  PLATFORM_KEY,
} from 'common/native-message'
import { PrivateUser } from 'common/user'
import {
  BROWSE_CHOICE_KEY,
  BROWSE_BROWSER_KEY,
  BROWSE_ENROLLMENT_KEY,
  DEVICE_HISTORY_KEY,
} from 'common/browse-rollout'
import { times, uniq } from 'lodash'
import { safeLocalStorage, safeSessionStorage } from 'web/lib/util/local'
import { isShellPage } from 'web/lib/native/native-message-source'
import { api } from '../api/api'

/**@deprecated, use useNativeInfo() instead */
export const getIsNative = () => {
  const { isNative } = getNativeInfo()
  return isNative
}

/**@deprecated, use useNativeInfo() instead */
export const getNativePlatform = () => {
  return getNativeInfo()
}

const getNativeInfo = () => {
  // The stored flags alone do not make this the app: a link carrying
  // ?nativePlatform= used to set them in any browser, sign-out keeps them, and
  // a frame shares them with the page around it. A page that took them at
  // their word would send its sign-in button's press to a shell that is not
  // there, or that will not hear a frame. So they count only on the page the
  // shell itself loaded; anywhere else this is not the app and has no
  // platform, whatever storage says.
  if (typeof window === 'undefined' || !isShellPage(window))
    return { isNative: false, platform: '' }
  const local = safeLocalStorage
  const ss = safeSessionStorage
  const isNative = local?.getItem(IS_NATIVE_KEY) || ss?.getItem(IS_NATIVE_KEY)
  const platform = local?.getItem(PLATFORM_KEY) || ss?.getItem(PLATFORM_KEY)
  return { isNative: isNative === 'true', platform }
}

// The logout path clears localStorage wholesale, which also drops the native
// flags. The legacy is-native/native-platform pair mostly survives that anyway
// (getNativeInfo falls back to sessionStorage, and the WebView re-injects them
// on every page load), but the v2 keys behind useNativeInfo() live only in
// localStorage and are re-written only from a ?nativePlatform= query — which an
// in-app reload of a client-side route doesn't carry. Carry all of them across
// the clear so the page keeps rendering as native.
export const clearLocalStoragePreservingNativeInfo = () => {
  // Without storage we can use, there's nothing to clear and touching it throws.
  if (typeof window === 'undefined' || !safeLocalStorage) return
  const { isNative, platform } = getNativeInfo()
  // These describe this browser, not the account. Keep the experiment and
  // explicit layout choice stable through logout, as well as native flags.
  const preserved = [
    ...NATIVE_INFO_LOCAL_KEYS,
    BROWSE_BROWSER_KEY,
    DEVICE_HISTORY_KEY,
    BROWSE_ENROLLMENT_KEY,
    BROWSE_CHOICE_KEY,
    // The sign-in itself, in browsers where Firebase has to keep it here. After
    // a sign-out it's gone already.
    ...times(localStorage.length, (i) => localStorage.key(i) ?? '').filter(
      (key) => key.startsWith('firebase:authUser:')
    ),
  ].map((key) => [key, safeLocalStorage?.getItem(key) ?? null] as const)
  localStorage.clear()
  if (isNative) setIsNativeOld(true, platform ?? '')
  preserved.forEach(([key, value]) => {
    if (value !== null) safeLocalStorage?.setItem(key, value)
  })
}

export const setIsNativeOld = (isNative: boolean, platform: string) => {
  const local = safeLocalStorage
  const ss = safeSessionStorage
  local?.setItem(IS_NATIVE_KEY, isNative ? 'true' : 'false')
  ss?.setItem(IS_NATIVE_KEY, isNative ? 'true' : 'false')
  if (platform) {
    local?.setItem(PLATFORM_KEY, platform)
    ss?.setItem(PLATFORM_KEY, platform)
  }
}

export const setInstalledAppPlatform = (
  privateUser: PrivateUser,
  platform: string
) => {
  if (privateUser.installedAppPlatforms?.includes(platform)) return
  api('me/private/update', {
    installedAppPlatforms: uniq([
      ...(privateUser.installedAppPlatforms ?? []),
      platform,
    ]),
  })
}
