import clsx from 'clsx'
import { sortBy } from 'lodash'
import { ReactNode, useState } from 'react'

import { Contract } from 'common/contract'
import { HOME_MOVERS_COUNT } from 'common/home/home-config'
import { GameRow } from 'web/components/sports/game-row'
import { useSportsSchedule } from 'web/hooks/use-sports-schedule'
import { hiddenTopic } from './use-home-contract'
import { MoverRow } from './mover-row'
import { TrackedMarket } from './tracked-market'

const PHONE_ROWS = 2

export function LiveNow(props: { movers: Contract[]; builtTime: number }) {
  const { builtTime } = props
  const [expanded, setExpanded] = useState(false)
  const { schedule } = useSportsSchedule('all')
  const games = sortBy(
    schedule?.games.filter(
      (game) =>
        game.status === 'live' &&
        !game.isResolved &&
        !game.isCanceled &&
        game.closeTime > Date.now() &&
        !hiddenTopic(game)
    ),
    'startTime'
  ).slice(0, 3)
  // A move can reverse while the page is open. Remove only its mover row.
  const [flat, setFlat] = useState<{ builtTime: number; ids: string[] }>({
    builtTime,
    ids: [],
  })
  if (flat.builtTime !== builtTime) setFlat({ builtTime, ids: [] })
  const movers = props.movers
    .filter((market) => !flat.ids.includes(market.id))
    .slice(0, HOME_MOVERS_COUNT)
  const count = games.length + movers.length
  if (!count) return null
  const phoneRows = expanded ? count : PHONE_ROWS

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div id="home-today" className="flex flex-1 flex-col gap-4">
        <TodaySection heading="Live now" phoneRows={phoneRows}>
          {games.map((game, index) => (
            <TrackedMarket
              key={game.id}
              market={game}
              rank={index + 1}
              block="live"
              className="flex flex-1 flex-col justify-center"
            >
              <GameRow game={game} variant="compact" showLeague grouped />
            </TrackedMarket>
          ))}
        </TodaySection>
        <TodaySection
          heading="Biggest moves today"
          phoneRows={phoneRows - games.length}
        >
          {movers.map((contract, index) => (
            <MoverRow
              key={`${builtTime}-${contract.id}`}
              contract={contract}
              rank={index + 1}
              onFlat={(id) =>
                setFlat(({ ids }) => ({ builtTime, ids: [...ids, id] }))
              }
            />
          ))}
        </TodaySection>
      </div>
      {count > PHONE_ROWS && (
        <button
          type="button"
          className="text-primary-800 hover:bg-primary-50 h-10 rounded-lg text-sm font-semibold md:hidden"
          aria-expanded={expanded}
          aria-controls="home-today"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  )
}

function TodaySection(props: {
  heading: string
  phoneRows: number
  children: ReactNode[]
}) {
  const { heading, phoneRows, children } = props
  if (!children.length) return null
  return (
    <section
      aria-label={heading}
      className={clsx(
        'flex-auto flex-col gap-3',
        phoneRows <= 0 ? 'hidden md:flex' : 'flex'
      )}
    >
      <h2 className="text-xl font-semibold">{heading}</h2>
      <div
        className={clsx(
          'divide-ink-200 border-ink-200 bg-canvas-0 dark:border-ink-300 flex flex-auto flex-col divide-y overflow-hidden rounded-xl border',
          phoneRows === 1 && 'max-md:[&>:nth-child(n+2)]:hidden',
          phoneRows === 2 && 'max-md:[&>:nth-child(n+3)]:hidden'
        )}
      >
        {children}
      </div>
    </section>
  )
}
