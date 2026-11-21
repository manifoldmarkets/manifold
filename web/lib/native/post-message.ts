import { webToNativeMessageType } from 'common/native-message'
import { getIsNative } from 'web/lib/native/is-native'
import { isFramedDocument } from 'web/lib/native/native-message-source'

export const postMessageToNative = (
  type: webToNativeMessageType,
  data: any
) => {
  const isNative = getIsNative()
  if (
    isNative &&
    // Only the page the shell loaded speaks to it. Android hands the bridge to
    // every frame, and the shell answers into the top page, so a framed copy
    // of the site (an embed) asking for something would have the answer land
    // on a page that never asked.
    !isFramedDocument(window) &&
    (window as any).ReactNativeWebView &&
    // NOTE: After the webview is killed on android due to OOM, postMessage will be undefined, see: https://github.com/react-native-webview/react-native-webview/issues/2680
    typeof (window as any).ReactNativeWebView.postMessage === 'function'
  ) {
    ;(window as any).ReactNativeWebView?.postMessage(
      JSON.stringify({
        type,
        data,
      })
    )
  }
}
