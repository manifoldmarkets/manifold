import { LinkPreview } from 'common/link-preview'
import { useRef, useState } from 'react'
import { useDebouncedEffect } from 'web/hooks/use-debounced-effect'
import { api } from 'web/lib/api/api'
import { safeLocalStorage } from 'web/lib/util/local'

/** Undefined while it loads, null if there is no preview for this address. */
export const useLinkPreview = (url: string, initial?: LinkPreview) => {
  const [loaded, setLoaded] = useState<{
    url: string
    preview: LinkPreview | null
  }>()
  const latestUrl = useRef(url)
  latestUrl.current = url
  useDebouncedEffect(
    () => {
      if (!url) return
      cachedLinkPreview(url.trim()).then((preview) => {
        if (latestUrl.current === url)
          setLoaded({ url, preview: preview ?? null })
      })
    },
    100,
    [url]
  )
  if (loaded?.url !== url) return initial
  return loaded.preview ?? initial ?? null
}

export const cachedLinkPreview = async (url: string) => {
  const cacheKey = `link-preview-${url}`
  const cached = safeLocalStorage?.getItem(cacheKey)
  if (cached) return JSON.parse(cached) as LinkPreview
  try {
    const preview = await api('fetch-link-preview', { url })
    if (preview) {
      safeLocalStorage?.setItem(cacheKey, JSON.stringify(preview))
    }
    return preview
  } catch (e) {
    // likely just it's not a valid URL
    console.warn(e)
  }
}
