import { keyBy } from 'lodash'

import type { WrappedMarket, WrappedMatch, WrappedStats } from 'common/wrapped'
import type { SupabaseDirectClient } from './init'

type Current = Pick<WrappedMarket, 'slug' | 'question' | 'creatorUsername'>

// Stored highlights keep the market's slug. Read the question and creator
// username again on every read, so renames and anonymized creators never come
// back from a stored snapshot, and drop highlights for markets that are no
// longer public.
export async function withCurrentMarkets<T extends WrappedStats<WrappedMatch>>(
  pg: SupabaseDirectClient,
  stats: T
): Promise<T> {
  const { favorite, best, worst, longshot, biggestCreation } = stats
  const slugs = [favorite, best, worst, longshot, biggestCreation]
    .map((market) => market?.slug)
    .filter((slug): slug is string => !!slug)
  if (!slugs.length) return stats
  const rows = await pg.manyOrNone<Current>(
    `select c.slug, c.question, u.username as "creatorUsername"
     from contracts c join users u on u.id = c.creator_id
     where c.slug = any($[slugs]::text[])
       and c.visibility = 'public' and c.deleted is not true`,
    { slugs }
  )
  const bySlug = keyBy(rows, 'slug')
  const current = <M extends WrappedMarket>(market: M | null): M | null => {
    const row = market ? bySlug[market.slug] : undefined
    if (!market || !row) return null
    return {
      ...market,
      question: row.question,
      creatorUsername: row.creatorUsername,
    }
  }
  return {
    ...stats,
    favorite: current(favorite),
    best: current(best),
    worst: current(worst),
    longshot: current(longshot),
    biggestCreation: current(biggestCreation),
  }
}
