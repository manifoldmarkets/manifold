import type { IconBaseProps, IconType } from 'react-icons'
import {
  TbBallBaseball,
  TbBallBasketball,
  TbBallAmericanFootball,
  TbBallFootball,
  TbBallTennis,
  TbBallVolleyball,
  TbBike,
  TbCricket,
  TbDeviceGamepad2,
  TbDisc,
  TbFlag,
  TbGolf,
  TbHorse,
  TbIceSkating,
  TbKarate,
  TbLayoutGrid,
  TbMountain,
  TbOlympics,
  TbPingPong,
  TbPlayHandball,
  TbRun,
  TbSwimming,
  TbSwords,
  TbTrophy,
} from 'react-icons/tb'

// Drawn in the Tabler icons' style (24px grid, round 2px strokes), for the
// sports Tabler has no icon for.
function TablerStyle(props: IconBaseProps & { paths: string[] }) {
  const { paths, strokeWidth = 2, ...rest } = props
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      width="1em"
      height="1em"
      {...rest}
    >
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}

/** A rugby ball: its seams run end to end (an American football has laces). */
const RugbyBall: IconType = (props) => (
  <TablerStyle
    {...props}
    paths={[
      'M16 3c-7.18 0 -13 5.82 -13 13a5 5 0 0 0 5 5c7.18 0 13 -5.82 13 -13a5 5 0 0 0 -5 -5',
      'M4.5 19.5c4.5 -1.5 13.5 -10.5 15 -15',
      'M4.5 19.5c1.5 -4.5 10.5 -13.5 15 -15',
    ]}
  />
)

/**
 * Australian football's four posts, two goal posts between two shorter, and
 * a ball through the middle.
 */
const AflPosts: IconType = (props) => (
  <TablerStyle
    {...props}
    paths={[
      'M3 21h18',
      'M4.5 21v-9',
      'M9 21v-17',
      'M15 21v-17',
      'M19.5 21v-9',
      'M12 6.5c1 0 1.5 1.1 1.5 2.5s-.5 2.5 -1.5 2.5s-1.5 -1.1 -1.5 -2.5s.5 -2.5 1.5 -2.5',
    ]}
  />
)

const icons = new Map<string, IconType>([
  ['all', TbLayoutGrid],
  ['afl', AflPosts],
  ['athletics', TbRun],
  ['baseball', TbBallBaseball],
  ['basketball', TbBallBasketball],
  ['combat-sports', TbKarate],
  ['cricket', TbCricket],
  ['cycling', TbBike],
  ['esports', TbDeviceGamepad2],
  ['fencing', TbSwords],
  ['football', TbBallAmericanFootball],
  ['golf', TbGolf],
  ['handball', TbPlayHandball],
  ['hockey', TbIceSkating],
  ['horse-racing', TbHorse],
  ['mma', TbKarate],
  ['motorsports', TbFlag],
  ['nrl', RugbyBall],
  ['olympics', TbOlympics],
  ['pickleball', TbPingPong],
  ['racing', TbFlag],
  ['road-bicycle-racing', TbBike],
  ['rock-climbing', TbMountain],
  ['rugby', RugbyBall],
  ['soccer', TbBallFootball],
  ['swimming', TbSwimming],
  ['tennis', TbBallTennis],
  ['ultimate-frisbee', TbDisc],
  ['volleyball', TbBallVolleyball],
])

export function SportNavIcon({
  sport,
  className = 'h-4 w-4 shrink-0 sm:h-[18px] sm:w-[18px]',
}: {
  /** A navigation family ('basketball', 'racing'…), or 'all'. */
  sport: string
  className?: string
}) {
  const Icon = icons.get(sport) ?? TbTrophy
  return (
    <Icon
      aria-hidden="true"
      focusable="false"
      strokeWidth={1.7}
      className={className}
    />
  )
}
