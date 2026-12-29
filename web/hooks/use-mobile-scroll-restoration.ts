import { debounce } from 'lodash'
import { useRouter } from 'next/router'
import { useEffect, useRef } from 'react'
import { getPageBox, scrollOpenedPages } from './use-back-keeps-place'
import { useIsMobile } from './use-is-mobile'

// Android uses native scroll
const isIOS = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) && !(window as any).MSStream

/**
 * Handles scroll restoration for the page-scroll-container on mobile.
 * When body is fixed and scrolling happens in a container, we need to
 * manually save and restore scroll positions per route.
 */
export function useMobileScrollRestoration() {
  const router = useRouter()
  const scrollPositions = useRef<Record<string, number>>({})
  const isMobile = useIsMobile()

  useEffect(() => {
    if (!isMobile || !isIOS()) return

    return scrollOpenedPages(
      getPageBox,
      (url) => scrollPositions.current[url] ?? 0
    )
  }, [isMobile])

  useEffect(() => {
    if (!isMobile || !isIOS()) return

    // Continuously save scroll position as user scrolls
    const saveScrollPosition = () => {
      const scrollContainer = getPageBox()
      if (scrollContainer) {
        scrollPositions.current[router.asPath] = scrollContainer.scrollTop
      }
    }

    const debouncedSaveScroll = debounce(saveScrollPosition, 100)

    // Prevent Next.js from scrolling window while a page opens
    const preventNextJsScroll = () => {
      if (window.scrollY !== 0) {
        window.scrollTo(0, 0)
      }
    }
    const handleRouteChangeComplete = (url: string) => {
      if (url.includes('#')) return
      window.addEventListener('scroll', preventNextJsScroll)
      setTimeout(
        () => window.removeEventListener('scroll', preventNextJsScroll),
        200
      )
    }

    // Listen to scroll events on the container
    const scrollContainer = getPageBox()
    scrollContainer?.addEventListener('scroll', debouncedSaveScroll, {
      passive: true,
    })

    // Save current scroll position one last time before navigating
    router.events.on('routeChangeStart', saveScrollPosition)
    router.events.on('routeChangeComplete', handleRouteChangeComplete)

    return () => {
      scrollContainer?.removeEventListener('scroll', debouncedSaveScroll)
      debouncedSaveScroll.cancel()
      router.events.off('routeChangeStart', saveScrollPosition)
      router.events.off('routeChangeComplete', handleRouteChangeComplete)
    }
  }, [router.events, router.asPath, isMobile])
}
