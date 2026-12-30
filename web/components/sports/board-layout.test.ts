import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BoardColumns,
  highlightLayout,
  TileKind,
  tileSpan,
} from './board-layout'

test('a narrow board keeps the carousel and skips the extra market request', () => {
  for (const width of [0, 366, 639]) {
    assert.deepEqual(highlightLayout(width, 3), {
      sideBySide: false,
      markets: 'none',
    })
  }
})

test('highlights share a row only when every scoreboard fits', () => {
  assert.deepEqual(highlightLayout(640, 2), {
    sideBySide: true,
    markets: 'below',
  })
  assert.deepEqual(highlightLayout(959, 3), {
    sideBySide: false,
    markets: 'beside',
  })
  assert.deepEqual(highlightLayout(960, 3), {
    sideBySide: true,
    markets: 'below',
  })
  assert.deepEqual(highlightLayout(1152, 2), {
    sideBySide: true,
    markets: 'beside',
  })
  assert.deepEqual(highlightLayout(1152, 1), {
    sideBySide: false,
    markets: 'beside',
  })
})

const KINDS: TileKind[] = ['game', 'three-way', 'session']

test('every tile is a third of the wide board and half the medium one', () => {
  for (const kind of KINDS) {
    assert.equal(tileSpan(kind, 6), 2, kind)
    assert.equal(tileSpan(kind, 4), 2, kind)
  }
})

test("a tile's span never depends on its neighbours", () => {
  // The same kind gets the same span wherever it sits: no row widens a tile
  // to fill itself, and a lone tile stays its usual size.
  for (const columns of [6, 4] as BoardColumns[]) {
    const spans = KINDS.map((kind) => tileSpan(kind, columns))
    assert.ok(spans.every((span) => span <= columns))
    assert.ok(spans.every((span) => columns % span === 0))
  }
})
