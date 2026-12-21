import { getApiUrl } from 'common/api/utils'
import type { Contract } from 'common/contract'
import { getShareUrl } from 'common/util/share'
import { NON_POINTS_BETS_LIMIT } from 'common/supabase/bets'
import { MAX_REPLAY_RECORDS } from './eligible'
import { checkReplayAbort, replaySignal } from './requests'
import {
  assertMarket,
  choices,
  hasBoard,
  tape,
  num,
  valid,
  type Answer,
  type Market,
  type Bet,
  type Tape,
  type Plan,
} from './model'
export type Source = {
  market: Market
  bets: Bet[]
  data: Tape
  options: ReturnType<typeof choices>
}
// Before history arrives, the editor can offer the answers on the market
// page. Only answers with public executions can have an individual replay.
export function replayView(
  answers: Pick<Answer, 'id' | 'text'>[],
  board: boolean,
  requested: string | undefined,
  initialAnswer?: string,
  single = false
) {
  const id = requested ?? (board ? '' : initialAnswer)
  const match = answers.find((a) => a.id === id)
  const answer = match ?? (board && !single ? undefined : answers[0])
  return { answer, unavailable: !!requested && !match }
}
// Only credit the exporter in the URL when the film credits them too.
export function captionUrl(
  contract: Contract,
  style: { credit?: string; private: boolean },
  answer?: string
) {
  const url = new URL(
    getShareUrl(contract, style.private ? undefined : style.credit)
  )
  if (answer) url.searchParams.set('answerId', answer)
  return url.toString()
}
type Progress = (v: string) => void
const api = getApiUrl('v0/')
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
let next = 0
export async function get<T>(
  path: string,
  signal: AbortSignal,
  base = api
): Promise<T> {
  for (let retry = 0; retry < 4; retry++) {
    checkReplayAbort(signal)
    const delay = Math.max(0, next - Date.now())
    next = Date.now() + delay + 155
    if (delay) await sleep(delay)
    checkReplayAbort(signal)
    let r: Response
    try {
      r = await fetch(base + path, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: replaySignal(signal, 25000),
      })
    } catch {
      checkReplayAbort(signal)
      if (retry < 2) {
        await sleep((retry + 1) * 700)
        continue
      }
      throw Error('Could not reach Manifold. Check your connection and retry.')
    }
    if (r.status === 404)
      throw Error(
        'This market could not be found. Refresh the page and try again.'
      )
    if (r.status === 429 || r.status >= 500) {
      await sleep(
        Math.min(
          45000,
          Math.max(
            1250 * 2 ** retry,
            Number(r.headers.get('retry-after') || 0) * 1000
          )
        )
      )
      continue
    }
    if (!r.ok)
      throw Error(
        'Manifold could not load this link (' +
          r.status +
          '). Check that it is a public market.'
      )
    return (await r.json()) as T
  }
  throw Error('Manifold is busy. Try again in a minute.')
}
// Page counts can be capped and exclude redemptions. Enforce the actual
// import limit here, including price updates on every linked answer.
const historyTooLarge = () =>
  Error('This market has too much history to replay in your browser.')

export async function historyBets(
  m: Market,
  signal: AbortSignal,
  progress: Progress
) {
  const seen = new Map<string, Bet>()
  // Spotlight values every linked bucket, including number and date markets.
  const linked = (m.answers?.length ?? 0) > 1 && m.shouldAnswersSumToOne
  const pageSize = linked ? 3000 : 1000
  let limit = pageSize
  let before = Infinity
  // Bound requests even when overlapping timestamps add few new records.
  for (let pageNumber = 0; ; pageNumber++) {
    if (pageNumber >= 64) throw historyTooLarge()
    const query = new URLSearchParams({
      contractId: m.id,
      limit: String(limit),
    })
    if (linked) query.set('includeZeroShareRedemptions', 'true')
    if (Number.isFinite(before)) query.set('beforeTime', String(before))
    const page = await get<Bet[]>('bets?' + query.toString(), signal)
    if (!Array.isArray(page))
      throw Error('Manifold returned unreadable trade data.')
    for (const b of page) {
      if (b.contractId !== m.id || !b.id) continue
      seen.set(b.id, b)
      if (seen.size > MAX_REPLAY_RECORDS) throw historyTooLarge()
    }
    progress('Reading the market · ' + num(seen.size) + ' records')
    if (page.length < limit) break
    const nextTime = Math.min(...page.map((b) => b.createdTime)) + 1
    // A block of redemptions can fill a whole page at the cursor. Retry
    // the same boundary once at the API maximum. Never skip a millisecond.
    if (nextTime === before && limit < NON_POINTS_BETS_LIMIT) {
      limit = NON_POINTS_BETS_LIMIT
      continue
    }
    if (!valid(nextTime) || nextTime >= before)
      throw Error(
        'Too many simultaneous trades to reconstruct the complete history.'
      )
    limit = pageSize
    before = nextTime
  }
  return [...seen.values()].reverse()
}
// Reopening a resolved market should not download thousands of unchanged
// trades again. Keep only one small, short-lived snapshot. Always recheck
// the market itself, and read annotations and portraits separately.
let recent:
  | { key: string; bets: Bet[]; timer: ReturnType<typeof setTimeout> }
  | undefined
async function replayBets(m: Market, signal: AbortSignal, progress: Progress) {
  checkReplayAbort(signal)
  if (!m.isResolved || !valid(m.lastBetTime))
    return historyBets(m, signal, progress)
  const key = JSON.stringify([
    m.id,
    m.lastBetTime,
    m.lastUpdatedTime,
    m.resolutionTime,
    m.shouldAnswersSumToOne,
  ])
  if (recent?.key === key) return recent.bets
  const bets = await historyBets(m, signal, progress)
  checkReplayAbort(signal)
  if (bets.length && bets.length <= 20000) {
    if (recent) clearTimeout(recent.timer)
    const timer = setTimeout(() => {
      recent = undefined
    }, 60000)
    recent = { key, bets, timer }
  }
  return bets
}

export async function loadMarket(
  contractId: string,
  answerId: string | undefined,
  signal: AbortSignal,
  progress: Progress
): Promise<Source> {
  progress('Looking up the market…')
  const market = await get<Market>(
    'market/' + encodeURIComponent(contractId),
    signal
  )
  assertMarket(market)
  if (market.id !== contractId) throw Error('Could not verify the market.')
  const bets = await replayBets(market, signal, progress)
  const options = choices(market, bets)
  const selected = options.find((v) => v.a.id === answerId)?.a ?? options[0]?.a
  if (market.answers?.length && !selected)
    throw Error('No answer has public executed trades yet.')
  return {
    market,
    bets,
    data: tape(market, bets, hasBoard(market) ? undefined : selected),
    options,
  }
}
export type Profile = {
  name?: string
  id: string
  username: string
  avatarUrl?: string
  isBannedFromPosting?: boolean
}
export type Avatar = { name: string; img?: HTMLCanvasElement }
export const cache = new Map<string, Avatar>()
const profiles = new Map<string, Profile>()
const prepared = new Set<string>()
// Release decoded images on dismiss. A full replay can have thousands of log entries.
export function clearPortraits() {
  cache.clear()
  profiles.clear()
  prepared.clear()
}
function allowed(raw: string) {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.port || u.username || u.password)
      return false
    return /^(?:lh[0-9]+\.googleusercontent\.com|storage\.googleapis\.com|firebasestorage\.googleapis\.com|(?:www\.)?manifold\.markets|pbs\.twimg\.com|avatars\.githubusercontent\.com|cdn\.discordapp\.com|(?:[a-z0-9-]+\.)?supabase\.co|images\.manifold\.markets)$/.test(
      u.hostname
    )
  } catch {
    return false
  }
}
export async function decode(raw: string, signal: AbortSignal, size = 168) {
  const r = await fetch(raw, {
    mode: 'cors',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: replaySignal(signal, 5200),
  })
  if (!r.ok || Number(r.headers.get('content-length')) > 9000000)
    throw Error('Image missing')
  const blob = await r.blob()
  if (blob.size > 9000000) throw Error('Image too large')
  const im = await createImageBitmap(blob)
  const c = document.createElement('canvas')
  c.width = c.height = size
  const ctx = c.getContext('2d')!,
    dim = Math.min(im.width, im.height)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(
    im,
    (im.width - dim) / 2,
    (im.height - dim) / 2,
    dim,
    dim,
    0,
    0,
    size,
    size
  )
  im.close()
  return c
}
// Keep the original cover and log budget. When faces are featured in flight,
// use a separate bounded set of thumbnails for switchers, busiest first.
export function portraitRoster(
  plan: Plan,
  extended: boolean,
  enlarge: boolean
) {
  // With no crowd the only portraits appear beside visible trades.
  const log = plan.showFeed ? plan.feed.map((i) => plan.tape.trades[i].uid) : []
  const all = [
    ...new Set([
      ...(plan.trader ? [plan.trader] : []),
      ...plan.selected,
      ...(plan.showFeed
        ? [...plan.stars].map((i) => plan.tape.trades[i].uid)
        : []),
      ...log,
    ]),
  ]
  const high = new Set(all.slice(0, 280))
  const photos = new Set(extended ? all : high)
  if (!extended && enlarge && plan.holders) {
    const switchers = plan.holders.people
      .filter((h) => !high.has(h.id))
      .map((h) => ({
        id: h.id,
        count: h.moves.filter((move) => move.crossing).length,
      }))
      .filter((h) => h.count > 0)
      .sort((a, b) => b.count - a.count)
    for (const h of switchers.slice(0, 512)) photos.add(h.id)
  }
  const roster = plan.showFeed ? [...new Set([...photos, ...log])] : [...photos]
  return { high, photos, roster, total: all.length }
}
export async function lookupProfiles(ids: string[], signal: AbortSignal) {
  if (!ids.length) return []
  // A single query parameter decodes as a scalar, not the array required by users/by-id.
  if (ids.length === 1)
    return [
      await get<Profile>(
        'user/by-id/' + encodeURIComponent(ids[0]) + '/lite',
        signal
      ),
    ]
  const query = new URLSearchParams()
  for (const id of ids) query.append('ids', id)
  return get<Profile[]>('users/by-id?' + query, signal)
}
export function searchTraders(
  contractId: string,
  term: string,
  signal: AbortSignal
) {
  const params = new URLSearchParams({ term, contractId, limit: '100' })
  return get<Profile[]>(
    '?' + params,
    signal,
    getApiUrl('search-contract-positions')
  )
}
export async function portraits(
  plan: Plan,
  signal: AbortSignal,
  progress: Progress,
  redraw: () => void,
  extended: boolean,
  enlarge: boolean
) {
  const { high, photos, roster, total } = portraitRoster(
    plan,
    extended,
    enlarge
  )
  const missing = roster.filter((id) => !profiles.has(id) && !prepared.has(id))
  for (let k = 0; k < missing.length; k += 55) {
    progress('Looking up ' + num(roster.length) + ' public profiles…')
    const result = await lookupProfiles(missing.slice(k, k + 55), signal).catch(
      () => []
    )
    checkReplayAbort(signal)
    for (const u of result)
      if (u.id && u.username && !u.isBannedFromPosting) {
        profiles.set(u.id, u)
        if (!cache.has(u.id)) cache.set(u.id, { name: u.username })
      }
  }
  let cursor = 0,
    complete = 0
  const ids = [...photos].filter(
    (id) =>
      (id === plan.trader
        ? (cache.get(id)?.img?.width ?? 0) < 360
        : !prepared.has(id) && !cache.get(id)?.img) &&
      allowed(profiles.get(id)?.avatarUrl || '')
  )
  const work = async () => {
    while (cursor < ids.length) {
      checkReplayAbort(signal)
      const id = ids[cursor++],
        u = profiles.get(id)!
      try {
        const img = await decode(
          u.avatarUrl!,
          signal,
          id === plan.trader ? 360 : high.has(id) ? 168 : 72
        )
        checkReplayAbort(signal)
        cache.set(id, { name: u.username, img })
      } catch {
        checkReplayAbort(signal)
      }
      prepared.add(id)
      complete++
      if (complete % 8 === 0 || complete === ids.length) {
        progress(
          'Loading portraits · ' + num(complete) + ' / ' + num(ids.length)
        )
        redraw()
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, work))
  const found = roster.filter((id) => cache.get(id)?.img).length
  return { found, total, remaining: total - photos.size }
}
