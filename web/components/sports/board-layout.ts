import { minBy, sumBy } from 'lodash'

/**
 * The shapes a tile on the game board comes in: a two-way game (teams,
 * players, fighters, a best-of series), a three-way game (a draw, or UFC's
 * Draw/NC), and an F1 session.
 */
export type TileKind = 'game' | 'three-way' | 'session'

/**
 * The board's grids: 6 columns when it's wide (three games across), 4 when
 * it's medium (two across). A phone's board is one column, every tile full
 * width.
 */
export type BoardColumns = 6 | 4

/** How many columns a tile takes, and the most a row may widen it to. */
type TileSpan = { span: number; max: number }

/**
 * - A game is a third of the wide board, half of the medium one.
 * - A three-way game is half the wide board, so home, Draw and away sit
 *   side by side; on the medium board it's half, stacked like a game.
 * - An F1 session is two thirds of the wide board (its favourites side by
 *   side) and the whole medium one.
 */
export const TILE_SPANS: Record<TileKind, Record<BoardColumns, TileSpan>> = {
  game: { 6: { span: 2, max: 3 }, 4: { span: 2, max: 4 } },
  'three-way': { 6: { span: 3, max: 6 }, 4: { span: 2, max: 4 } },
  session: { 6: { span: 4, max: 6 }, 4: { span: 4, max: 4 } },
}

/**
 * How many columns each tile takes, so tiles in schedule order fill whole
 * rows with no holes: a row is filled in order, and when the next tile
 * doesn't fit, the row's spare columns go one at a time to its narrowest
 * tile that can still widen. The last row is filled the same way only if no
 * tile has to grow by more than half; otherwise it ends short, as a grid's
 * last row does. A section that's a single row always fills it, so one game
 * on its own isn't a third of the board beside empty space. Pure: the same
 * tiles always get the same spans.
 */
export function packBoardRows(
  kinds: readonly TileKind[],
  columns: BoardColumns
): number[] {
  const spans: number[] = []
  let row: number[] = []
  let used = 0
  let rows = 0
  const fill = (last: boolean) => {
    const spare = columns - used
    if (spare <= 0 || row.length === 0) return
    const limit = (i: number) => {
      const { span, max } = TILE_SPANS[kinds[i]][columns]
      if (!last) return max
      return rows === 0 ? columns : Math.min(max, Math.floor(span * 1.5))
    }
    if (last && sumBy(row, (i) => limit(i) - spans[i]) < spare) return
    for (let left = spare; left > 0; left--) {
      const narrowest = minBy(
        row.filter((i) => spans[i] < limit(i)),
        (i) => spans[i]
      )
      if (narrowest === undefined) return
      spans[narrowest]++
    }
  }
  kinds.forEach((kind, i) => {
    const span = Math.min(TILE_SPANS[kind][columns].span, columns)
    if (used + span > columns) {
      fill(false)
      row = []
      used = 0
      rows++
    }
    spans[i] = span
    row.push(i)
    used += span
  })
  fill(true)
  return spans
}
