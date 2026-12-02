import clsx from 'clsx'
import { ReactNode } from 'react'
import { packBoardRows, TileKind } from './board-layout'

/** A tile for the board: what it is (its shape) and what it shows. */
export type BoardTile = { key: string; kind: TileKind; node: ReactNode }

/**
 * The card view's board: a grid of tiles sized by the board's own width, not
 * the window's. A phone's board is one column; from 32rem it's 4 columns
 * (two games across), from 60rem 6 (three across). Each tile's span on the
 * 4- and 6-column grids comes from packBoardRows, so the rows fill without
 * holes in schedule order, and a row's tiles share its height.
 */
export function BoardGrid(props: { tiles: BoardTile[] }) {
  const { tiles } = props
  const kinds = tiles.map((tile) => tile.kind)
  const medium = packBoardRows(kinds, 4)
  const wide = packBoardRows(kinds, 6)
  return (
    <div className="@container/board min-w-0">
      {/* Dense flow is a backstop: the spans already fill every row. */}
      <div className="@[32rem]/board:grid-cols-4 @[60rem]/board:grid-cols-6 grid grid-flow-row-dense grid-cols-1 gap-3">
        {tiles.map((tile, i) => (
          <div
            key={tile.key}
            className={clsx(
              'grid min-w-0',
              MEDIUM_SPAN[medium[i]],
              WIDE_SPAN[wide[i]]
            )}
          >
            {tile.node}
          </div>
        ))}
      </div>
    </div>
  )
}

// Written out in full so Tailwind generates each one.
const MEDIUM_SPAN: Record<number, string> = {
  1: '@[32rem]/board:col-span-1',
  2: '@[32rem]/board:col-span-2',
  3: '@[32rem]/board:col-span-3',
  4: '@[32rem]/board:col-span-4',
}
const WIDE_SPAN: Record<number, string> = {
  1: '@[60rem]/board:col-span-1',
  2: '@[60rem]/board:col-span-2',
  3: '@[60rem]/board:col-span-3',
  4: '@[60rem]/board:col-span-4',
  5: '@[60rem]/board:col-span-5',
  6: '@[60rem]/board:col-span-6',
}
