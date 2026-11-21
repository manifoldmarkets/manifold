// Tells the page the native app shell loaded, and the messages the shell
// delivers to it, apart from everything else: a normal browser, a copy of the
// site inside a frame, and messages that another window sent to this page.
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
// browser sets all three and the sender cannot choose them, so no window of
// another origin can produce the shell's shape.
//
// WHAT THIS DOES NOT DO. It stops other origins. It cannot authenticate the
// shell against script that runs on our own origin: such script (in this
// document, or in a same-origin frame or popup that can reach this window) can
// build and dispatch the same event, and nothing on the event tells the two
// apart. That is no new power for it, since script on our origin can already
// do whatever the page can, but it does mean the event's shape is not proof of
// the shell. Proof needs the shell's help: a value only it and the page it
// loaded know, sent with every message. Until the app does that, keeping
// script we did not write off our origin is what this relies on.
//
// Outside the app there is no shell, so nothing is accepted there at all. The
// bridge object is looked up as "exists", not "has a working postMessage":
// after Android kills the WebView's renderer the object can come back without
// its method (react-native-webview#2680) while the shell still delivers
// messages, the sign-in hand-off among them.

// The parts of `window` this module looks at.
export type ShellWindow = {
  self: unknown
  top: unknown
  // Defined in the page by the shell's WebView.
  ReactNativeWebView?: unknown
  // The browser's own constructors, where there is a browser.
  Node?: unknown
  HTMLCollection?: unknown
}

// True for a copy of the site shown inside another page's frame, an embed for
// instance. The shell loads the site as the top document, so a framed copy is
// never the page it talks to, even inside the app (where Android hands the
// bridge object to every frame).
export const isFramedDocument = (win: Pick<ShellWindow, 'self' | 'top'>) => {
  try {
    return win.self !== win.top
  } catch {
    return true
  }
}

// `window.ReactNativeWebView` is not always something the WebView defined. For
// a name nothing has defined, a browser answers `window.<name>` with whatever
// in the page carries that name: an element with that id or name, a collection
// when several do, or the window of a frame with that name. Content people
// write can put such an element on a page (an image in a post keeps its
// attributes) with no script at all, and a bare "is it there?" would then take
// an ordinary browser for the app. An element, a collection and a window are
// everything the browser can substitute (HTML: "named access on the Window
// object"), so those three are what is ruled out here.
const isPageContent = (win: ShellWindow, value: object) => {
  try {
    const { Node, HTMLCollection } = win
    if (typeof Node === 'function' && value instanceof Node) return true
    if (typeof HTMLCollection === 'function' && value instanceof HTMLCollection)
      return true
    // The same three by what they are like, for an object from another
    // document, where instanceof says no. A window's `window` is itself, and
    // that much can be read even on another site's window.
    const probe = value as {
      window?: unknown
      nodeType?: unknown
      item?: unknown
      namedItem?: unknown
    }
    return (
      probe.window === value ||
      typeof probe.nodeType === 'number' ||
      (typeof probe.item === 'function' &&
        typeof probe.namedItem === 'function')
    )
  } catch {
    // Reading it was refused, as another site's window does. Not the bridge.
    return true
  }
}

/**
 * The bridge object the app's WebView defines in the page, or undefined. Every
 * "is this the app?" and every message to or from the shell goes through this
 * one lookup. It asks whether the object exists, not whether its postMessage
 * works (see the note at the top).
 */
export const getNativeBridge = (win: ShellWindow): object | undefined => {
  let value: unknown
  try {
    value = win.ReactNativeWebView
  } catch {
    return undefined
  }
  if (value === null) return undefined
  if (typeof value !== 'object' && typeof value !== 'function') return undefined
  return isPageContent(win, value) ? undefined : value
}

export const hasNativeBridge = (win: ShellWindow) =>
  getNativeBridge(win) !== undefined

// True only for the page the shell itself loaded. Stored flags and the
// ?nativePlatform= query say "app" too, but anybody who can write a link can
// set those in any browser; the bridge object cannot be set from outside.
export const isShellPage = (win: ShellWindow) =>
  hasNativeBridge(win) && !isFramedDocument(win)

// True in a copy of the site framed by the page the shell loaded (an embed
// seen inside the app). Only a frame of our own origin can tell: for any
// other, looking at the top window is refused.
export const isFramedInShellPage = (win: ShellWindow) => {
  try {
    return isFramedDocument(win) && isShellPage(win.top as ShellWindow)
  } catch {
    return false
  }
}

// What such a frame dispatches on the top window to have that page get the
// signed-in user from the shell (see firebaseLogin). The frame itself still
// never uses the bridge.
export const SIGN_IN_REQUESTED = 'manifold-sign-in-requested'

// The fields of a 'message' event this module reads. A real MessageEvent fits.
export type MessageSourceFields = {
  isTrusted: boolean
  origin: string
  source: unknown
}

// Stops other origins; cannot authenticate against same-origin script (above).
export const isMessageFromNativeShell = (
  event: MessageSourceFields,
  // getNativeBridge(window)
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
