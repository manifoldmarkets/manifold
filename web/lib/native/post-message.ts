import { webToNativeMessageType } from 'common/native-message'
import { getIsNative } from 'web/lib/native/is-native'
import { getNativeBridge } from 'web/lib/native/native-message-source'

/**
 * Hands a message to the app shell and says whether it was handed over. It is
 * not, and nothing happens, outside the app, in a copy of the site inside a
 * frame, and while the bridge has lost its postMessage.
 */
export const postMessageToNative = (
  type: webToNativeMessageType,
  data: unknown
): boolean => {
  // Only the page the shell loaded speaks to it, which is what getIsNative()
  // is true for. Android hands the bridge to every frame, and the shell
  // answers into the top page, so a framed copy of the site (an embed) asking
  // for something would have the answer land on a page that never asked.
  if (!getIsNative()) return false
  const bridge: { postMessage?: unknown } | undefined = getNativeBridge(window)
  // NOTE: After the webview is killed on android due to OOM, postMessage will be undefined, see: https://github.com/react-native-webview/react-native-webview/issues/2680
  if (typeof bridge?.postMessage !== 'function') return false
  bridge.postMessage(JSON.stringify({ type, data }))
  return true
}
