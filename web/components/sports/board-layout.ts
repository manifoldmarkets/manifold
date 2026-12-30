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

/** The fixture picker shares a row with one scoreboard when both fit.
 * Neither width nor market availability changes the featured fixtures. */
export function highlightLayout(
  width: number,
  highlights: number,
  days: number
) {
  const showPicker = highlights > 1 && width >= 760
  // A side panel needs a useful fallback if market details are unavailable.
  // Dropping the column after a fetch would move the game's trade buttons.
  const beside = !showPicker && days > 1
  return {
    showPicker,
    markets: width < 640 ? 'none' : beside ? 'beside' : 'below',
  } as const
}
