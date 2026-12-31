import { safeJsonParse } from 'common/util/json'
import Router from 'next/router'
import { useEffect } from 'react'
import { safeSessionStorage } from 'web/lib/util/local'

const GIVE_UP_AFTER_MS = 5000
const READER_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown']

// On iPhones the page scrolls inside this box instead of in the window (see
// components/layout/page.tsx).
export const getPageBox = () =>
  document.querySelector<HTMLElement>('.page-scroll-container')

/**
 * Makes Back and Forward return to where the reader was on the page.
 *
 * Next does that once, as the page opens. Many pages open as a short loading
 * screen, which can't be scrolled that far, so the reader ended up at the top.
 * This does it again whenever the page gets longer, until it is there.
 * On iPhones useMobileScrollRestoration does this instead.
 */
export const useBackKeepsPlace = () => {
  useEffect(
    () =>
      scrollOpenedPages(
        () => (getPageBox() ? null : document.scrollingElement),
        (_url, returned) => (returned ? getPlaceSavedByNext() : undefined)
      ),
    []
  )
}

// Next's own record, which it doesn't document. Should a new version keep it
// elsewhere or in another form, there is nothing here and nothing is done.
const getPlaceSavedByNext = () => {
  const key = `__next_scroll_${window.history.state?.key}`
  const top = safeJsonParse(safeSessionStorage?.getItem(key))?.y
  return typeof top === 'number' && top > 0 ? top : undefined
}

/**
 * Asks `getTop` how far down each page should be when it opens (undefined to
 * leave it alone) and scrolls there, trying again as the page gets longer: for
 * a few seconds if it `returned`, by Back or Forward, else for a moment. It
 * stops as soon as it is there, the reader does anything, something else
 * scrolls the page, or another page is opened.
 */
export const scrollOpenedPages = (
  getScroller: () => Element | null,
  getTop: (url: string, returned: boolean) => number | undefined
) => {
  let returned = false
  let frame = 0 // Not 0 while there is still some way to go.

  const stop = () => {
    cancelAnimationFrame(frame)
    frame = 0
    for (const type of READER_EVENTS)
      window.removeEventListener(type, onReader, true)
  }
  const onReader = (e: Event) => {
    // The tail end of the sideways swipe that goes Back on a trackpad.
    const { deltaX, deltaY } = e as WheelEvent
    if (Math.abs(deltaX) > Math.abs(deltaY)) return
    stop()
  }

  const scrollTo = (top: number, keepTrying: boolean) => {
    const giveUpAt = Date.now() + (keepTrying ? GIVE_UP_AFTER_MS : 100)
    let height = 0
    let reached = 0
    const look = () => {
      const scroller = getScroller()
      if (scroller && scroller.scrollHeight !== height) {
        height = scroller.scrollHeight
        // The browser goes no further than the end of the page.
        scroller.scrollTop = top
        reached = scroller.scrollTop
        if (reached > top - 1) return stop()
      } else if (scroller && Math.abs(scroller.scrollTop - reached) > 1) {
        // Something else scrolled.
        return stop()
      }
      if (Date.now() > giveUpAt) return stop()
      frame = requestAnimationFrame(look)
    }
    for (const type of READER_EVENTS)
      window.addEventListener(type, onReader, { capture: true, passive: true })
    look()
  }

  const onStart = (url: string, options?: { shallow: boolean }) => {
    // Back and Forward change the address before the page, everything else
    // after it. (Next can be done with a popstate before we'd hear of it.)
    const { pathname, search } = new URL(url, window.location.href)
    const { location } = window
    const isAddress = pathname + search === location.pathname + location.search
    const isRefresh = url === Router.asPath
    returned = isAddress && !isRefresh
    // A page that tidies up its address while loading is still loading.
    if (returned || !(isRefresh || options?.shallow)) stop()
  }
  const onComplete = (url: string) => {
    // It is still on its way, or the hash (a comment, say) is the place to be.
    if (frame || url.includes('#')) return
    const top = getTop(url, returned)
    if (top !== undefined) scrollTo(top, returned)
  }

  Router.events.on('routeChangeStart', onStart)
  Router.events.on('routeChangeComplete', onComplete)
  return () => {
    stop()
    Router.events.off('routeChangeStart', onStart)
    Router.events.off('routeChangeComplete', onComplete)
  }
}
