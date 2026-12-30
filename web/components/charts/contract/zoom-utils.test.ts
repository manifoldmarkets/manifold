import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { type ScaleTime, scaleTime } from 'd3-scale'
import type { CPMMContract } from 'common/contract'
import {
  mountComponent,
  openPage,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

// Run (from web/):
//   node -r ./test-register.cjs --test components/charts/contract/zoom-utils.test.ts

const contract = {
  id: 'market',
  createdTime: 1000,
  lastBetTime: 9000,
} as CPMMContract
const point = (x: number) => ({ x, y: 0.5 })
const pagePoints = [1000, 5000, 9000].map(point)

type Points = ReturnType<typeof point>[]
let requests: { answer: (points: Points) => void; fail: () => void }[]
let closePage: () => void

const getBetPointsBetween = () =>
  new Promise<Points>((answer, reject) =>
    requests.push({ answer, fail: () => reject(new Error('no answer')) })
  )
// Loaded after the stand-in, so it can't be a static import.
standIn({ 'common/bets': { getBetPointsBetween } })
const { useDataZoomFetcher } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./zoom-utils') as typeof import('./zoom-utils')

beforeEach(() => {
  requests = []
  closePage = openPage().close
  // Failed requests are logged.
  mock.method(console, 'error', () => {})
})

afterEach(async () => {
  await unmountAll()
  mock.restoreAll()
  closePage()
})

// Mounts the hook as the yes/no chart does, and waits for the request it makes
// at the start. `zoom` shows a stretch of time and waits for its request.
const mountChart = async () => {
  const chart = { loading: false, times: [] as number[] }
  let viewXScale: ScaleTime<number, number> | undefined
  const { rerender } = await mountComponent(() => {
    const { points, loading } = useDataZoomFetcher({
      contract,
      viewXScale,
      points: pagePoints,
    })
    chart.loading = loading
    chart.times = points.map((p) => p.x)
    return null
  })
  const debounced = () => settled(() => setTimeout(150))
  const zoom = async (min: number, max: number) => {
    viewXScale = scaleTime([min, max], [0, 100])
    await rerender()
    await debounced()
  }
  await debounced()
  return { chart, zoom }
}

test('a failed request leaves the points there are and stops the spinner', async () => {
  const { chart, zoom } = await mountChart()
  assert.equal(chart.loading, true)

  await settled(() => requests[0].fail())
  assert.deepEqual(chart, { loading: false, times: [1000, 5000, 9000] })

  await zoom(4000, 6000)
  assert.equal(chart.loading, true)
  await settled(() => requests[1].answer([4500, 5500].map(point)))
  assert.deepEqual(chart, { loading: false, times: [4500, 5500] })
})

test('zooming out after a failed request does not leave only the zoomed points', async () => {
  const { chart, zoom } = await mountChart()
  await zoom(4000, 6000)
  await settled(() => requests[1].answer([4500, 5500].map(point)))
  await zoom(1000, 9000)
  await settled(() => requests[2].fail())
  assert.deepEqual(chart, { loading: false, times: [1000, 5000, 9000] })
})

test('a late answer or failure for an earlier zoom changes nothing', async () => {
  const { chart, zoom } = await mountChart()
  await zoom(4000, 6000)
  await zoom(7000, 9000)

  await settled(() => requests[1].fail())
  assert.equal(chart.loading, true)

  await settled(() => requests[2].answer([7500, 8500].map(point)))
  await settled(() => requests[0].answer([1000, 2000].map(point)))
  assert.deepEqual(chart, { loading: false, times: [7500, 8500] })
})
