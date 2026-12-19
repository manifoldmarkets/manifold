import type {
  WrappedMarket,
  WrappedMarketRef,
  WrappedMatch,
  WrappedStats,
} from 'common/wrapped'
import type { SupabaseDirectClient } from './init'

type Current = Omit<WrappedMarket, 'contractId'> & { id: string }

// Stored highlights keep only the market's id. Read the question, slug and
// creator username on every read, so renames and anonymized creators never come
// back from a stored snapshot. Drop any highlight whose market is no longer
// public, was deleted, has no slug to link to, or has no id.
export async function withCurrentMarkets(
  pg: SupabaseDirectClient,
  stats: WrappedStats<WrappedMatch, WrappedMarketRef>
): Promise<WrappedStats<WrappedMatch>> {
  const { favorite, best, worst, longshot, biggestCreation } = stats
  const ids = [favorite, best, worst, longshot, biggestCreation]
    .map((market) => market?.contractId)
    .filter((id): id is string => !!id)
  const rows = ids.length
    ? await pg.manyOrNone<Current>(
        `select c.id, c.question, c.slug, u.username as "creatorUsername"
         from contracts c join users u on u.id = c.creator_id
         where c.id = any($[ids]::text[]) and c.visibility = 'public'
           and c.deleted is not true and c.question is not null and c.slug <> ''`,
        { ids }
      )
    : []
  const byId = new Map(rows.map((row) => [row.id, row]))
  const current = <M extends WrappedMarketRef>(
    market: M | null
  ): (M & WrappedMarket) | null => {
    const row = market?.contractId ? byId.get(market.contractId) : undefined
    if (!market || !row) return null
    const { question, slug, creatorUsername } = row
    return { ...market, question, slug, creatorUsername }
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
