import { getDisplayProbability } from 'common/calculate'
import { Contract, isMultiCpmm } from 'common/contract'
import { getSubtopics } from 'common/topics'
import { DAY_MS, HOUR_MS } from 'common/util/time'
const groups = (name: string, include = (_: string) => true) =>
  [
    ...new Set(
      getSubtopics(name).flatMap(([, label, ids]) =>
        include(label) ? ids : []
      )
    ),
  ].join(',')

export const topics = {
  Politics: groups('🗳️ Politics'),
  AI: groups('💻 Technology', (name) => name === 'AI'),
  Business: groups('💵 Business'),
  Sports: groups('🏟️ Sports'),
  Science: groups(
    '💻 Technology',
    (name) => name === 'Science' || name === 'Climate'
  ),
  Culture: groups('🎬 Culture'),
}

const valid = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1
export function quote(c: Contract, now: number) {
  if (
    c.outcomeType === 'BINARY' &&
    c.pool &&
    Number.isFinite(c.pool.YES) &&
    c.pool.YES > 0 &&
    Number.isFinite(c.pool.NO) &&
    c.pool.NO > 0 &&
    Number.isFinite(c.p) &&
    c.p > 0 &&
    c.p < 1
  ) {
    const p = getDisplayProbability(c)
    if (!valid(p)) return
    const diff = c.probChanges?.day
    const change =
      now - c.createdTime >= DAY_MS && Number.isFinite(diff) && valid(p - diff)
        ? Math.round(100 * diff)
        : undefined
    return { p, change, answer: undefined }
  }
  if (c.outcomeType === 'MULTIPLE_CHOICE' && isMultiCpmm(c)) {
    const leader = c.answers
      ?.filter((a) => !a.resolution && a.text?.trim() && valid(a.prob))
      .sort((a, b) => b.prob - a.prob)[0]
    if (leader)
      return { p: leader.prob, change: undefined, answer: leader.text }
  }
}

export function homeSelection(markets: Contract[], now: number) {
  const priced = markets.filter(
    (m) => m.outcomeType === 'BINARY' && quote(m, now)
  )
  const active = priced.filter(
    (m) =>
      Number.isFinite(m.uniqueBettorCount) &&
      m.uniqueBettorCount >= 30 &&
      Number.isFinite(m.uniqueBettorCountDay) &&
      m.uniqueBettorCountDay >= 10 &&
      (m.closeTime ?? Infinity) > now + 12 * HOUR_MS
  )
  const lead =
    active.sort((a, b) => b.uniqueBettorCountDay - a.uniqueBettorCountDay)[0] ??
    priced[0]
  const move = (m: Contract) => Math.abs(quote(m, now)?.change ?? 0)
  const movers = priced
    .filter((m) => m !== lead && move(m) > 0)
    .sort((a, b) => move(b) - move(a))
    .slice(0, 3)
  const explore = markets
    .filter((m) => m !== lead && !movers.includes(m))
    .slice(0, 6)
  return { lead, movers, explore }
}
