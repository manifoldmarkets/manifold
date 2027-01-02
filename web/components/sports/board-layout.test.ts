import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BoardColumns,
  carouselNeighbors,
  highlightLayout,
  spotlightNeighbors,
  swipeStep,
  TileKind,
  tileSpan,
} from './board-layout'

test('a pair slides back and forth, a trio wraps, and a solo event has no peeks', () => {
  assert.deepEqual(carouselNeighbors(1, 0), {
    previous: undefined,
    next: undefined,
  })
  assert.deepEqual(carouselNeighbors(2, 0), { previous: undefined, next: 1 })
  assert.deepEqual(carouselNeighbors(2, 1), { previous: 0, next: undefined })
  assert.deepEqual(carouselNeighbors(3, 0), { previous: 2, next: 1 })
  assert.deepEqual(carouselNeighbors(3, 2), { previous: 1, next: 0 })
})

test('a pull moves one spotlight, a short drag springs back, a flick advances', () => {
  assert.equal(swipeStep(-90, 360, 420), 1)
  assert.equal(swipeStep(110, 750, 600), -1)
  assert.equal(swipeStep(-52, 360, 300), 0)
  assert.equal(swipeStep(40, 360, 70), -1)
  assert.equal(swipeStep(-10, 360, 9), 0)
  assert.equal(swipeStep(-90, 0, 120), 0)
})

test('a narrow board keeps its carousel without a side column', () => {
  for (const width of [0, 366, 640, 759]) {
    assert.deepEqual(highlightLayout(width, 3), {
      wide: false,
      showPicker: false,
    })
  }
})

test('a wide scoreboard only needs a picker for multiple fixtures', () => {
  for (const width of [760, 960, 1152]) {
    for (const count of [1, 2, 3]) {
      assert.deepEqual(highlightLayout(width, count), {
        wide: true,
        showPicker: count > 1,
      })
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

test('spotlight previews wrap around and never duplicate an event', () => {
  for (const count of [0, 1, 2]) {
    assert.equal(spotlightNeighbors(count, 0), undefined)
  }
  assert.deepEqual(spotlightNeighbors(3, 0), { previous: 2, next: 1 })
  assert.deepEqual(spotlightNeighbors(3, 1), { previous: 0, next: 2 })
  assert.deepEqual(spotlightNeighbors(3, 2), { previous: 1, next: 0 })
  assert.deepEqual(spotlightNeighbors(5, 0), { previous: 4, next: 1 })
})
