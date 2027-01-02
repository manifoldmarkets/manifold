import { flagImageCode } from 'common/sports'

// Market titles use the short team code, answers also carry the full name.
// Resolve both through the same helper as the sports match card.
const flag = /\p{Regional_Indicator}{2}/u
const teams: Record<string, string> = {
  ENG: 'England',
  SCO: 'Scotland',
  WAL: 'Wales',
  NIR: 'Northern Ireland',
}
export type FlagImages = ReadonlyMap<string, HTMLImageElement>
export const hasFlag = (text: string) => flag.test(text)
export function flagParts(text: string) {
  const parts: (string | { code: string; fallback: string })[] = []
  let i = 0
  for (const match of text.matchAll(/\p{Regional_Indicator}{2}\uFE0F?\s*/gu)) {
    if (match.index > i) parts.push(text.slice(i, match.index))
    i = match.index + match[0].length
    const next = text.slice(i)
    const team = next.match(
      /^(?:Northern Ireland|England|Scotland|Wales|ENG|SCO|WAL|NIR)\b/i
    )?.[0]
    const emoji = match[0].slice(0, 4)
    const code = flagImageCode(
      emoji,
      team && (teams[team.toUpperCase()] ?? team)
    )
    const fallback = /^[\p{L}\d]/u.test(next) ? '' : code.toUpperCase()
    parts.push({ code, fallback })
  }
  if (i < text.length) parts.push(text.slice(i))
  return parts
}
export function plainLabel(s: string) {
  return !hasFlag(s)
    ? s
    : flagParts(s)
        .map((p) => (typeof p === 'string' ? p : p.fallback))
        .join('')
}
export function flagKey(texts: string[]) {
  const codes = new Set<string>()
  for (const s of texts)
    if (hasFlag(s))
      for (const part of flagParts(s))
        if (typeof part !== 'string' && part.code) codes.add(part.code)
  return [...codes].sort().join(',')
}
export async function loadFlags(key: string, signal: AbortSignal) {
  const result = new Map<string, HTMLImageElement>()
  const codes = key.split(',').filter(Boolean)
  // CORS is required on every image drawn to a canvas used for video.
  const worker = async () => {
    while (codes.length && !signal.aborted) {
      const code = codes.shift()!
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.referrerPolicy = 'no-referrer'
      const cancel = () => img.removeAttribute('src')
      signal.addEventListener('abort', cancel, { once: true })
      try {
        img.src = 'https://flagcdn.com/' + code + '.svg'
        await img.decode()
        if (!signal.aborted) result.set(code, img)
      } catch {
        // Keep the team name usable when a flag is unavailable.
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, codes.length) }, worker))
  return result
}

function runs(
  c: CanvasRenderingContext2D,
  text: string,
  size: number,
  images?: FlagImages
) {
  return flagParts(text).map((part) => {
    if (typeof part !== 'string') {
      const img = images?.get(part.code)
      if (img) return { img, width: size * 1.35 }
    }
    const str = typeof part === 'string' ? part : part.fallback
    return { str, width: c.measureText(str).width }
  })
}
export function labelWidth(
  c: CanvasRenderingContext2D,
  text: string,
  size: number,
  images?: FlagImages
) {
  if (!hasFlag(text)) return c.measureText(text).width
  return runs(c, text, size, images).reduce((sum, r) => sum + r.width, 0)
}
export function drawFlagLabel(
  c: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  size: number,
  max: number,
  images?: FlagImages
) {
  const parts = runs(c, text, size, images)
  const width = parts.reduce((sum, r) => sum + r.width, 0)
  if (!width) return
  const scale = Math.min(1, max / width)
  const dx =
    c.textAlign === 'center' ? width / 2 : c.textAlign === 'right' ? width : 0
  c.save()
  c.translate(x - scale * dx, y)
  c.scale(scale, 1)
  c.textAlign = 'left'
  for (const r of parts) {
    if (r.img) {
      const w = 1.12 * size,
        h = 0.74 * size
      c.save()
      c.beginPath()
      c.roundRect(0, -0.74 * size, w, h, 0.075 * size)
      c.clip()
      c.drawImage(r.img, 0, -0.74 * size, w, h)
      c.lineWidth = 0.036 * size
      c.strokeStyle = 'rgba(95,108,129,.34)'
      c.stroke()
      c.restore()
    } else if (r.str) c.fillText(r.str, 0, 0)
    c.translate(r.width, 0)
  }
  c.restore()
}
