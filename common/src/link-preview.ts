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
    let preview
    if (fetchPage) {
      const page = await fetchPage(url)
      page.data = onlyPreviewTags(page.data)
      preview = await getPreviewFromContent(page)
    } else {
      preview = await getLinkPreview(url)
    }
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

/**
 * The tags a preview is made from. Reading a whole page takes the parser
 * minutes if its tags are nested deeply enough, and blocks everything else.
 */
export const onlyPreviewTags = (html: string) => {
  const kept: string[] = []
  let size = 0
  const keep = (tag: string) => {
    // A longer one is no use, and slow to read if it's all attributes.
    if (tag.length > 10_000) return
    kept.push(tag)
    size += tag.length
  }
  const opening =
    /<(?:(title|meta|link|img|script|style|noscript|iframe|textarea)(?=[\s/>])|!--)/gi
  let match
  while (kept.length < 1000 && size < 500_000 && (match = opening.exec(html))) {
    const name = match[1]?.toLowerCase()
    // A comment can end with the dashes it starts with.
    let end = name ? endOfTag(html, opening.lastIndex) : opening.lastIndex - 2
    if (name === 'meta' || name === 'link' || name === 'img') {
      keep('<' + escapeTags(html.slice(match.index + 1, end)))
    } else if (name !== 'title' || html[end - 2] !== '/') {
      // What looks like a tag in a script, style or comment isn't one.
      const closing = name ? new RegExp(`</${name}[\\s/>]`, 'gi') : /-->/g
      closing.lastIndex = end
      const close = closing.exec(html)
      if (!close) break
      if (name === 'title')
        keep(`<title>${escapeTags(html.slice(end, close.index))}</title>`)
      end = closing.lastIndex
    }
    opening.lastIndex = end
  }
  return kept.join('\n')
}

// So that the parser finds no other tags in what we keep, wherever it thinks
// that a tag ends.
const escapeTags = (html: string) => html.replace(/</g, '&lt;')

const endOfTag = (html: string, start: number) => {
  let quote = ''
  let last = ''
  for (let i = start; i < html.length; i++) {
    const c = html[i]
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === '>') return i + 1
    // Anywhere else, a quote is part of a name or value.
    else if (last === '=' && (c === '"' || c === "'")) quote = c
    if (c.trim()) last = c
  }
  return html.length
}

export async function fetchLinkPreviews(urls: string[]) {
  const previews = (
    await Promise.all(urls.map((url) => fetchLinkPreview(url)))
  ).filter((preview): preview is LinkPreview => preview !== undefined)

  return keyBy(previews, 'url')
}
