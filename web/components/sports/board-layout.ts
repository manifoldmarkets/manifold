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

/** The scoreboard and event picker must both fit the available board. */
export function highlightLayout(width: number, highlights: number) {
  const wide = width >= 760
  return { wide, showPicker: wide && highlights > 1 }
}

/** With only two events, both sides would point at the same event. */
export function spotlightNeighbors(count: number, current: number) {
  if (count < 3) return
  return {
    previous: (current + count - 1) % count,
    next: (current + 1) % count,
  }
}

// With two panels each one has a fixed place. Move back and forth without
// duplicating the other panel or teleporting it across the center.
export function carouselNeighbors(count: number, current: number) {
  return (
    spotlightNeighbors(count, current) ?? {
      previous: current > 0 ? current - 1 : undefined,
      next: current + 1 < count ? current + 1 : undefined,
    }
  )
}

/** Advance one event on a deliberate pull or a short, quick flick. */
export function swipeStep(dx: number, width: number, elapsedMs: number) {
  const distance = Math.abs(dx)
  if (width <= 0 || !Number.isFinite(distance)) return 0
  const flick = elapsedMs > 0 && distance >= 32 && distance / elapsedMs >= 0.5
  return flick || distance >= Math.min(96, width * 0.22) ? (dx < 0 ? 1 : -1) : 0
}
