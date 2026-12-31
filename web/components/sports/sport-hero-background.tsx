import clsx from 'clsx'
import type { ScheduleGame, ScheduleTeam } from 'common/sports-schedule'
import { spotlightFamily } from 'common/sports-spotlight'
import { SportNavIcon } from './sport-nav-icon'

// Balls can extend off the edge. Keep athletes and equipment in full view.
const ballSports = new Set([
  'baseball',
  'basketball',
  'football',
  'nrl',
  'rugby',
  'soccer',
  'tennis',
  'volleyball',
])

/** Team colors follow the scoreboard order, including three-way markets.
 * Keep colors on decorative layers so text uses the normal theme tokens. */
export function SportHeroBackground({
  game,
  left,
  right,
}: {
  game: Pick<ScheduleGame, 'sport' | 'sportsLeagueKey' | 'navigationLeagueKey'>
  left: Pick<ScheduleTeam, 'answerId' | 'color'>
  right: Pick<ScheduleTeam, 'answerId' | 'color'>
}) {
  const family = spotlightFamily(game)
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
    >
      {[left, right].map((team, i) => (
        <div
          key={team.answerId}
          className={clsx(
            'text-primary-500 absolute inset-y-0 w-1/2 overflow-hidden',
            i ? 'right-0 -scale-x-100' : 'left-0'
          )}
          style={{ color: team.color ?? undefined }}
        >
          <div className="absolute inset-0 bg-gradient-to-r from-current to-transparent opacity-[0.14]" />
          <SportNavIcon
            sport={family}
            className={clsx(
              'absolute left-0 top-[46%] h-auto -translate-y-1/2 opacity-[0.17]',
              ballSports.has(family)
                ? 'w-[54%] max-w-[13.5rem] -translate-x-[32%] -rotate-12 stroke-[0.4]'
                : 'max-w-36 w-[39%] stroke-[0.65]'
            )}
          />
        </div>
      ))}
    </div>
  )
}
