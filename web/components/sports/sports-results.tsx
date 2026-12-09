import { useState } from 'react'
import { createPortal } from 'react-dom'
import { RaceSessionEvent, raceSessionSearchText } from 'common/race-weekends'
import { ScheduleGame, SportInfo } from 'common/sports-schedule'
import { Col } from 'web/components/layout/col'
import { GameRow, GameRowSkeleton } from './game-row'
import { SearchToggle } from './game-feed-tools'
import { RaceSessionCard } from './race-session-card'
import { groupResultDays, resultTime } from './results-days'
import { GameList, SectionHeader } from './schedule-list'
import { SearchAllMarkets } from './sports-market-sections'
import { EventNoun, itemsNoun, pluralNoun } from './sports-nouns'
import { useBoardQuery, useSearchText } from './sports-url-state'

/** How far back the schedule's results go. */
export const RESULTS_DAYS = 7
// Rows drawn at first; a week of a busy sport is about 150.
const FIRST_ROWS = 50

type ResultItem = ScheduleGame | RaceSessionEvent
const isSession = (item: ResultItem): item is RaceSessionEvent =>
  'session' in item

/**
 * Finished games (and F1 sessions) by the day they were played, newest
 * first: Today, Last night, then each date. A search by team (or driver)
 * narrows them; one that finds nothing offers the sport's market search.
 */
export function SportsResults(props: {
  games: ScheduleGame[]
  /**
   * Finished F1 sessions, listed among the games by their start
   * (raceSessionEvent for each session of a finished weekend).
   */
  sessions: RaceSessionEvent[]
  loading: boolean
  /** The sport (or All) the market search covers. */
  sport: SportInfo | 'all'
  /** The page's events: games, fights, races. */
  noun: EventNoun
  toolsSlot?: HTMLElement | null
}) {
  const { games, sessions, loading, sport, toolsSlot } = props
  const { state, update } = useBoardQuery()
  const [query, setQuery] = useSearchText(state.q, (q) => update({ q }))
  const [limit, setLimit] = useState(FIRST_ROWS)
  const all: ResultItem[] = [...games, ...sessions]
  const noun = itemsNoun(all, props.noun)
  const plural = pluralNoun(noun)
  const normalized = query.trim().toLowerCase()
  const shown = normalized
    ? all.filter((item) =>
        (isSession(item)
          ? raceSessionSearchText(item)
          : `${item.home.name} ${item.home.shortName} ${item.away.name} ${item.away.shortName} ${item.league}`.toLowerCase()
        ).includes(normalized)
      )
    : all
  // Each day counts all its results; the rows are drawn a page at a time.
  let budget = limit
  const days = groupResultDays(shown, (item) => resultTime(item)).flatMap(
    (day) => {
      if (budget <= 0) return []
      const rows = day.items.slice(0, budget)
      budget -= rows.length
      return [{ ...day, rows }]
    }
  )
  const more = shown.length - Math.min(limit, shown.length)
  const label = sport === 'all' ? '' : `${sport.label} `

  const search = (
    <SearchToggle
      query={query}
      onQuery={setQuery}
      label={`Search ${plural}`}
      placeholder={noun === 'race' ? 'Search races or drivers' : 'Search teams'}
    />
  )
  const tools =
    toolsSlot === undefined ? (
      <div className="flex justify-end">{search}</div>
    ) : (
      toolsSlot && createPortal(search, toolsSlot)
    )

  if (loading && all.length === 0)
    return (
      <Col className="gap-2" role="status" aria-label="Loading results">
        {tools}
        <GameList>
          {[0, 1, 2].map((i) => (
            <GameRowSkeleton key={i} variant="compact" />
          ))}
        </GameList>
      </Col>
    )

  return (
    <Col className="min-w-0 gap-5">
      {tools}
      {all.length === 0 ? (
        <Col className="border-ink-200 gap-1 rounded-xl border border-dashed px-5 py-8 text-center">
          <h3 className="text-ink-900 font-semibold">
            No {label}results in the last {RESULTS_DAYS} days
          </h3>
          <p className="text-ink-500 text-sm">
            Finished {plural} show here once they end.
          </p>
        </Col>
      ) : shown.length === 0 ? (
        <Col className="border-ink-200 items-center gap-1 rounded-xl border border-dashed px-5 py-8 text-center">
          <h3 className="text-ink-900 font-semibold">
            No results match "{query.trim()}"
          </h3>
          <p className="text-ink-500 text-sm">
            Results cover the last {RESULTS_DAYS} days.
          </p>
          <SearchAllMarkets query={query} sport={sport} />
        </Col>
      ) : (
        <>
          {days.map((day) => (
            <Col key={day.key} className="gap-2">
              <SectionHeader
                label={day.label}
                sublabel={day.sublabel}
                count={day.items.length}
                unit={itemsNoun(day.items, noun)}
                plural={pluralNoun(itemsNoun(day.items, noun))}
              />
              <GameList>
                {day.rows.map((item) =>
                  isSession(item) ? (
                    <RaceSessionCard
                      key={item.id}
                      event={item}
                      variant="compact"
                      showLeague
                    />
                  ) : (
                    <GameRow
                      key={item.id}
                      game={item}
                      variant="compact"
                      grouped
                      showLeague
                    />
                  )
                )}
              </GameList>
            </Col>
          ))}
          {more > 0 && (
            <button
              type="button"
              onClick={() => setLimit((n) => n + FIRST_ROWS * 2)}
              className="border-ink-200 text-primary-700 hover:bg-canvas-50 min-h-[44px] rounded-lg border px-3 text-sm font-semibold"
            >
              Show {Math.min(more, FIRST_ROWS * 2)} more results
            </button>
          )}
        </>
      )}
    </Col>
  )
}
