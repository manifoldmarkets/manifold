import clsx from 'clsx'
import Link from 'next/link'
import { BDL_LEAGUES, BdlLeagueKey } from 'common/bdl/leagues'
import { leagueHref, ScheduleGame, sportPath } from 'common/sports-schedule'
import { SPORTS_LEAGUE_LABEL_CLASS } from 'web/components/contract/market-title-label'

/**
 * A game's league as an official market's title shows it, in the brown
 * ticker letters ("NFL", "LA LIGA"), linking to the league's games.
 */
export function GameLeagueLink(props: {
  game: Pick<ScheduleGame, 'league' | 'navigationLeagueKey' | 'sport'>
  className?: string
}) {
  const { game, className } = props
  const key = game.navigationLeagueKey
  return key ? (
    <LeagueLink league={key} className={className} />
  ) : (
    <LeagueLinkView
      label={game.league}
      name={game.league}
      href={sportPath(game.sport)}
      className={className}
    />
  )
}

/** A league's link in the ticker letters, by its key: "F1", "EPL". */
export function LeagueLink(props: {
  league: BdlLeagueKey
  className?: string
}) {
  const { league, className } = props
  const { label, shortLabel } = BDL_LEAGUES[league]
  return (
    <LeagueLinkView
      label={shortLabel}
      name={label}
      href={leagueHref(league)}
      className={className}
    />
  )
}

function LeagueLinkView(props: {
  label: string
  name: string
  href: string
  className?: string
}) {
  const { label, name, href, className } = props
  return (
    <Link
      href={href}
      title={`All ${name} games`}
      className={clsx(
        SPORTS_LEAGUE_LABEL_CLASS,
        'shrink-0 whitespace-nowrap uppercase leading-tight hover:underline',
        className
      )}
    >
      {label}
    </Link>
  )
}
