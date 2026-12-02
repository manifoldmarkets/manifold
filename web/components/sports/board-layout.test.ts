import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BoardColumns,
  packBoardRows,
  TILE_SPANS,
  TileKind,
} from './board-layout'

const g: TileKind = 'game'
const t: TileKind = 'three-way'
const s: TileKind = 'session'

/** Rows as CSS grid auto-placement makes them: a tile that doesn't fit wraps. */
function rows(spans: number[], columns: number) {
  const out: number[][] = [[]]
  let used = 0
  for (const span of spans) {
    if (used + span > columns) {
      out.push([])
      used = 0
    }
    out[out.length - 1].push(span)
    used += span
  }
  return out
}

test('games run three across a wide board and two across a medium one', () => {
  assert.deepEqual(packBoardRows([g, g, g, g, g, g], 6), [2, 2, 2, 2, 2, 2])
  assert.deepEqual(packBoardRows([g, g, g, g], 4), [2, 2, 2, 2])
})

test('a last row of two games fills the row; a lone one ends short', () => {
  assert.deepEqual(packBoardRows([g, g, g, g, g], 6), [2, 2, 2, 3, 3])
  assert.deepEqual(packBoardRows([g, g, g, g], 6), [2, 2, 2, 2])
  assert.deepEqual(packBoardRows([g, g, g], 4), [2, 2, 2])
})

test('a section of one row fills it', () => {
  assert.deepEqual(packBoardRows([g], 6), [6])
  assert.deepEqual(packBoardRows([g], 4), [4])
  assert.deepEqual(packBoardRows([g, g], 6), [3, 3])
  assert.deepEqual(packBoardRows([t], 6), [6])
  assert.deepEqual(packBoardRows([g, t], 6), [3, 3])
})

test('three-way games pair up on a wide board, two across on a medium one', () => {
  assert.deepEqual(packBoardRows([t, t, t, t], 6), [3, 3, 3, 3])
  assert.deepEqual(packBoardRows([t, t, t], 4), [2, 2, 2])
  // A lone last one stays half width rather than doubling.
  assert.deepEqual(packBoardRows([t, t, t], 6), [3, 3, 3])
})

test('mixed rows widen the narrowest tile instead of leaving a hole', () => {
  // three-way + game leaves one column when the next three-way comes.
  assert.deepEqual(packBoardRows([t, g, t, t], 6), [3, 3, 3, 3])
  // Two games before a three-way: both widen to half.
  assert.deepEqual(packBoardRows([g, g, t, t], 6), [3, 3, 3, 3])
  // A session after a game fits beside it.
  assert.deepEqual(packBoardRows([g, s, g, g, g], 6), [2, 4, 2, 2, 2])
})

test('a session takes two thirds, and the whole row when nothing fits beside it', () => {
  assert.deepEqual(packBoardRows([s, t, t], 6), [6, 3, 3])
  assert.deepEqual(packBoardRows([s], 6), [6])
  assert.deepEqual(packBoardRows([s, g], 6), [4, 2])
  assert.deepEqual(packBoardRows([g, s, g], 4), [4, 4, 2])
})

test('every row but the last is full, and no tile leaves its span range', () => {
  const kinds: TileKind[] = [g, t, s]
  // A fixed pseudo-random sequence, so the test is deterministic.
  let seed = 7
  const next = () => (seed = (seed * 48271) % 2147483647)
  for (const columns of [6, 4] as BoardColumns[]) {
    for (let run = 0; run < 300; run++) {
      const tiles = Array.from(
        { length: 1 + (next() % 14) },
        () => kinds[next() % 3]
      )
      const spans = packBoardRows(tiles, columns)
      const laid = rows(spans, columns)
      laid.slice(0, -1).forEach((row) =>
        assert.equal(
          row.reduce((a, b) => a + b, 0),
          columns,
          `${tiles.join(',')} @${columns}`
        )
      )
      // A section of one row may widen a tile past its usual most.
      if (laid.length === 1)
        assert.equal(
          spans.reduce((a, b) => a + b, 0),
          columns
        )
      spans.forEach((span, i) => {
        const { span: natural, max } = TILE_SPANS[tiles[i]][columns]
        assert.ok(
          span >= Math.min(natural, columns) &&
            span <= (laid.length === 1 ? columns : max)
        )
      })
    }
  }
})

test('the same tiles always get the same spans', () => {
  const tiles: TileKind[] = [t, g, g, s, t, g, t, t, g]
  assert.deepEqual(packBoardRows(tiles, 6), packBoardRows(tiles, 6))
})
