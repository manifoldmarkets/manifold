/**
 * The shapes a tile on the game board comes in: a two-way game (teams,
 * players, fighters, a best-of series), a three-way game (a draw, or UFC's
 * Draw/NC), and an F1 session.
 */
export type TileKind = 'game' | 'three-way' | 'session'

/**
 * The board's grids: 6 columns when it's wide (three tiles across), 4 when
 * it's medium (two across). A phone's board is one column, every tile full
 * width.
 */
export type BoardColumns = 6 | 4

/**
 * How many columns each kind of tile takes. Every tile is the same small
 * size, a third of the wide board and half the medium one: a three-way game
 * stacks home, Draw and away, and an F1 session its two favourites, as a game
 * stacks its teams. A tile's size never depends on its neighbours, so a row
 * that ends short just ends. A kind gets a wider span here only when it shows
 * much more than a game does.
 */
export const TILE_SPANS: Record<TileKind, Record<BoardColumns, number>> = {
  game: { 6: 2, 4: 2 },
  'three-way': { 6: 2, 4: 2 },
  session: { 6: 2, 4: 2 },
}

export const tileSpan = (kind: TileKind, columns: BoardColumns) =>
  TILE_SPANS[kind][columns]

/** Each scoreboard needs about a phone's width. */
export const highlightColumns = (width: number) =>
  width >= 960 ? 3 : width >= 640 ? 2 : 1

/** When the highlights don't all fit, keep the carousel in one column.
 * This never changes which fixtures the feed assigns to the spotlight. */
export function highlightLayout(width: number, highlights: number) {
  const columns = highlightColumns(width)
  const sideBySide = highlights > 1 && highlights <= columns
  const used = sideBySide ? highlights : 1
  return {
    sideBySide,
    markets: columns === 1 ? 'none' : used < columns ? 'beside' : 'below',
  } as const
}
