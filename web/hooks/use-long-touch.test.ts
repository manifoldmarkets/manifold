// Run from web/: node -r ./test-register.cjs --test hooks/use-long-touch.test.ts
import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import useLongTouch from './use-long-touch'

let clicks: number, longTouches: number
let props: ReturnType<typeof useLongTouch>

beforeEach(() => {
  clicks = longTouches = 0
  const LikeButton = () => {
    props = useLongTouch(
      () => longTouches++,
      () => clicks++
    )
    return null
  }
  renderToStaticMarkup(createElement(LikeButton))
})

const event = (fields = {}) =>
  ({ preventDefault: mock.fn(), stopPropagation: mock.fn(), ...fields } as any)
const isPrevented = (e: any) => e.preventDefault.mock.callCount() > 0

test('a click event alone is enough, as from a keyboard or screen reader', () => {
  props.onClick(event())
  assert.equal(clicks, 1)
})

// Newer than the Node types installed here.
const getTimers = (t: { mock: unknown }) => (t.mock as any).timers

test('holding Enter clicks once', () => {
  const first = event({ key: 'Enter', repeat: false })
  const repeated = event({ key: 'Enter', repeat: true })
  props.onKeyDown(first)
  props.onKeyDown(repeated)
  assert.equal(isPrevented(first), false)
  assert.equal(isPrevented(repeated), true)
})

test('a tap is left to the click event; a long touch is not a click', (t) => {
  const timers = getTimers(t)
  timers.enable({ apis: ['setTimeout'] })

  const tapEnd = event()
  props.onTouchStart()
  timers.tick(100)
  props.onTouchEnd(tapEnd)
  timers.tick(1000)
  assert.equal(isPrevented(tapEnd), false)
  assert.equal(longTouches, 0)

  const longEnd = event()
  props.onTouchStart()
  timers.tick(500)
  assert.equal(longTouches, 1)
  props.onTouchEnd(longEnd)
  assert.equal(isPrevented(longEnd), true)
  assert.equal(clicks, 0)
})

test('scrolling cancels a long touch', (t) => {
  const timers = getTimers(t)
  timers.enable({ apis: ['setTimeout'] })
  props.onTouchStart()
  props.onTouchMove()
  timers.tick(1000)
  assert.equal(longTouches, 0)
})
