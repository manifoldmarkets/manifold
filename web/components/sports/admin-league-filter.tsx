import type { ReactNode } from 'react'
import { groupBy } from 'lodash'
import {
  BDL_LEAGUE_KEYS,
  BDL_LEAGUES,
  isBdlLeagueKey,
} from 'common/bdl/leagues'
import type { BdlLeagueKey } from 'common/bdl/leagues'
import { SPORT_LEAGUE_LABEL, type SportId } from 'common/sports-calendar'

export type AdminLeagueSelection = BdlLeagueKey | 'all'

const sportNames: Partial<Record<SportId, string>> = {
  nba: 'Basketball',
  wnba: 'Basketball',
  cbb: 'Basketball',
  wcbb: 'Basketball',
  nfl: 'Football',
  cfb: 'Football',
  mlb: 'Baseball',
  cbase: 'Baseball',
  nhl: 'Hockey',
}

const groupedAdminLeagues = Object.entries(
  groupBy(
    BDL_LEAGUE_KEYS.filter((key) => key !== 'f1'),
    (key) => {
      const { adapter, sportId } = BDL_LEAGUES[key]
      return adapter === 'esports'
        ? 'Esports'
        : sportNames[sportId] ?? SPORT_LEAGUE_LABEL[sportId]
    }
  )
)

export function AdminLeagueFilter({
  value,
  choose,
  disabled,
}: {
  value: AdminLeagueSelection
  choose: (league: AdminLeagueSelection) => void
  disabled: boolean
}) {
  return (
    <label className="text-ink-700 grid w-fit max-w-full gap-1 text-sm">
      League
      <select
        className="border-ink-300 bg-canvas-0 min-h-[40px] max-w-full rounded border px-2"
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const league = event.target.value
          if (league === 'all' || isBdlLeagueKey(league)) choose(league)
        }}
      >
        <option value="all">All leagues</option>
        {groupedAdminLeagues.map(([sport, leagues]) => (
          <optgroup key={sport} label={sport}>
            {leagues.map((key) => (
              <option key={key} value={key}>
                {BDL_LEAGUES[key].label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </label>
  )
}

export function AdminLeagueGroups({
  selected,
  children,
}: {
  selected: AdminLeagueSelection
  children: (key: BdlLeagueKey) => ReactNode
}) {
  return (
    <>
      {groupedAdminLeagues.map(([sport, leagues]) => {
        const visible =
          selected === 'all'
            ? leagues
            : leagues.filter((key) => key === selected)
        if (!visible.length) return null
        return (
          <div key={sport} className="grid gap-1">
            <h3 className="text-ink-600 text-sm font-semibold">{sport}</h3>
            <ul
              aria-label={sport}
              className="border-ink-200 divide-ink-200 divide-y rounded-lg border"
            >
              {visible.map(children)}
            </ul>
          </div>
        )
      })}
    </>
  )
}
