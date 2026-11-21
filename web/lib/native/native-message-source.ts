// Tells a message the native app shell delivered apart from one that another
// window sent to this page.
//
// The shell (native/, a react-native-webview WebView around this site) has no
// channel of its own into the page. Its messages arrive because it runs a
// script inside this document that builds an event and dispatches it:
//
//   iOS      webview.postMessage  -> window.dispatchEvent(new MessageEvent('message', { data }))
//   Android  webview.postMessage  -> document.dispatchEvent(new MessageEvent('message', { data }))
//   both     the sign-in hand-off -> document.dispatchEvent(new MessageEvent('message', { data }))
//
// (react-native-webview RNCWebViewImpl.m postMessage and RNCWebViewManagerImpl.kt
// "postMessage", unchanged from 11.23 to 13.15, which is every version the app
// has shipped with; the hand-off is postAuthToWebview in native/App.tsx.)
//
// An event that script builds and dispatches is never trusted and, built from
// { data } alone, has an empty origin and no source. A message that another
// window sends with postMessage (a frame embedded in the page, a popup, the
// page that opened this one) is the opposite on every count: the browser
// dispatches it, so isTrusted is true, origin is the sender's origin ('null'
// for a sandboxed frame, never empty) and source is the sender's window. The
// browser sets all three and the sender cannot choose them, so no other window
// can produce the shell's shape. Only script already running in this document
// can, and that script could call the handlers directly.
//
// Outside the app there is no shell, so nothing is accepted there at all. The
// bridge object is looked up as "exists", not "has a working postMessage":
// after Android kills the WebView's renderer the object can come back without
// its method (react-native-webview#2680) while the shell still delivers
// messages, the sign-in hand-off among them.

// The fields of a 'message' event this module reads. A real MessageEvent fits.
export type MessageSourceFields = {
  isTrusted: boolean
  origin: string
  source: unknown
}

export const isMessageFromNativeShell = (
  event: MessageSourceFields,
  // window.ReactNativeWebView, which the shell's WebView defines in the page.
  nativeBridge: unknown
) =>
  !!nativeBridge &&
  event.isTrusted === false &&
  event.origin === '' &&
  (event.source === null || event.source === undefined)

// The { type, data } the shell sent, or null for an event that did not come
// from the shell or does not carry one.
export const readNativeMessage = (
  event: MessageSourceFields & { data: unknown },
  nativeBridge: unknown
): { type: unknown; data: unknown } | null => {
  if (!isMessageFromNativeShell(event, nativeBridge)) return null
  if (typeof event.data !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(event.data)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { type, data } = parsed as { type?: unknown; data?: unknown }
  return { type, data }
}
