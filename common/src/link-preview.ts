import { getLinkPreview, getPreviewFromContent } from 'link-preview-js'
import { keyBy } from 'lodash'
import { removeUndefinedProps } from './util/object'

export type LinkPreview = {
  image?: string
  url: string
  title: string
  description?: string
  siteName?: string
}

export type LinkPreviews = { [url: string]: LinkPreview }

/**
 * If you get CORS errors: you cannot run this on the client.
 * This is meant to be used on the server or static props.
 * Try clientFetchLinkPreview instead
 */
export async function fetchLinkPreview(
  url: string,
  // For links that anyone can send us: how to fetch the page safely.
  fetchPage?: (
    url: string
  ) => Promise<{ url: string; headers: Record<string, string>; data: string }>
) {
  try {
    const preview = fetchPage
      ? await getPreviewFromContent(await fetchPage(url))
      : await getLinkPreview(url)
    if (!('title' in preview)) {
      return undefined
    }
    const { title, description, siteName, images } = preview

    return removeUndefinedProps({
      url,
      title,
      description,
      siteName,
      image: images.length ? images[0] : undefined,
    }) as LinkPreview
  } catch (error) {
    console.error(error)
    return undefined
  }
}

export async function fetchLinkPreviews(urls: string[]) {
  const previews = (
    await Promise.all(urls.map((url) => fetchLinkPreview(url)))
  ).filter((preview): preview is LinkPreview => preview !== undefined)

  return keyBy(previews, 'url')
}
