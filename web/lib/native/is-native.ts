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
import { uniq } from 'lodash'
import { safeLocalStorage, safeSessionStorage } from 'web/lib/util/local'
import { hasNativeBridge } from 'web/lib/native/native-message-source'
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
  if (typeof window === 'undefined') return { isNative: false, platform: '' }
  const local = safeLocalStorage
  const ss = safeSessionStorage
  const isNative = local?.getItem(IS_NATIVE_KEY) || ss?.getItem(IS_NATIVE_KEY)
  const platform = local?.getItem(PLATFORM_KEY) || ss?.getItem(PLATFORM_KEY)
  // The stored flag alone does not make this the app: a link carrying
  // ?nativePlatform= used to set it in any browser, and sign-out keeps it. A
  // browser left with the flag would send its sign-in button's press to a shell
  // that is not there. Only the shell's WebView has the bridge object, so
  // without it the flag is ignored.
  return { isNative: isNative === 'true' && hasNativeBridge(window), platform }
}

// The logout path clears localStorage wholesale, which also drops the native
// flags. The legacy is-native/native-platform pair mostly survives that anyway
// (getNativeInfo falls back to sessionStorage, and the WebView re-injects them
// on every page load), but the v2 keys behind useNativeInfo() live only in
// localStorage and are re-written only from a ?nativePlatform= query — which an
// in-app reload of a client-side route doesn't carry. Carry all of them across
// the clear so the page keeps rendering as native.
export const clearLocalStoragePreservingNativeInfo = () => {
  if (typeof window === 'undefined') return
  const { isNative, platform } = getNativeInfo()
  // These describe this browser, not the account. Keep the experiment and
  // explicit layout choice stable through logout, as well as native flags.
  const preserved = [
    ...NATIVE_INFO_LOCAL_KEYS,
    BROWSE_BROWSER_KEY,
    DEVICE_HISTORY_KEY,
    BROWSE_ENROLLMENT_KEY,
    BROWSE_CHOICE_KEY,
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
