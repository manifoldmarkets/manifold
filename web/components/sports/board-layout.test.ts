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
    assert.deepEqual(highlightLayout(width, 3, 2), {
      showPicker: false,
      markets: 'none',
    })
  }
})

test('the desktop picker takes the spare column only with multiple events', () => {
  for (const n of [2, 3]) {
    for (const width of [640, 759])
      assert.deepEqual(highlightLayout(width, n, 2), {
        showPicker: false,
        markets: 'beside',
      })
    for (const width of [760, 960, 1152])
      assert.deepEqual(highlightLayout(width, n, 2), {
        showPicker: true,
        markets: 'below',
      })
  }
  assert.deepEqual(highlightLayout(1152, 1, 2), {
    showPicker: false,
    markets: 'beside',
  })
})

test('without a choice of dates, market details never take a side column', () => {
  for (const days of [0, 1]) {
    for (const width of [640, 759, 760, 1152]) {
      assert.equal(highlightLayout(width, 1, days).markets, 'below')
      assert.equal(highlightLayout(width, 3, days).markets, 'below')
    }
  }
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
