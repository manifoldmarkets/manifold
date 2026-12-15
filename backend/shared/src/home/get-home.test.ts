import { setImmediate } from 'timers'

import {
  createHomePayload,
  createHomeCache,
  limitHomePayload,
} from 'api/get-home'
import { Contract } from 'common/contract'
import { HOME_CACHE_MS, HOME_MAX_PAYLOAD_BYTES } from 'common/home/home-config'
import { HomePayload } from 'common/home/home-types'
import { HOUR_MS } from 'common/util/time'
import { log } from 'shared/utils'

jest.mock('shared/utils', () => ({
  log: { warn: jest.fn(), error: jest.fn() },
}))
jest.mock('shared/supabase/init', () => ({}))
jest.mock('shared/home/home-candidates', () => ({}))

const payload = () =>
  createHomePayload({
    contracts: ['a', 'b', 'c', 'd', 'e'].map(
      (id) => ({ id, question: 'x'.repeat(500) } as Contract)
    ),
    featured: [
      { id: 'a', tradersToday: 12 },
      { id: 'b', tradersToday: 10 },
    ],
    movers: [{ id: 'c' }],
    tabs: [
      { key: 'ai', markets: ['a', 'd', 'e'].map((id) => ({ id })) },
      { key: 'trending', markets: [{ id: 'c' }] },
    ],
  })

describe('Home cache', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('reports age at send time without changing the cached payload', async () => {
    const first = payload()
    const get = createHomeCache(async () => first)
    await expect(get()).resolves.toEqual({ ...first, ageMs: 0 })
    jest.advanceTimersByTime(50 * 60_000)
    await expect(get()).resolves.toEqual({ ...first, ageMs: 50 * 60_000 })
    expect(first).not.toHaveProperty('ageMs')
    jest.setSystemTime(first.builtTime - 1)
    await expect(get()).resolves.toEqual({ ...first, ageMs: 0 })
  })

  it('keeps a payload at the byte limit within budget after adding ageMs', async () => {
    const data = payload()
    const padding =
      HOME_MAX_PAYLOAD_BYTES - Buffer.byteLength(JSON.stringify(data))
    data.contracts.a.question += 'x'.repeat(padding)
    expect(Buffer.byteLength(JSON.stringify(data))).toBe(HOME_MAX_PAYLOAD_BYTES)
    const get = createHomeCache(async () => limitHomePayload(data))
    await get()
    jest.advanceTimersByTime(HOUR_MS)
    const response = await get()
    expect(response.ageMs).toBe(HOUR_MS)
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(
      HOME_MAX_PAYLOAD_BYTES
    )
  })

  it('shares a cold build and serves the prior timestamp while one refresh is pending', async () => {
    let finish!: (value: HomePayload) => void
    const build = jest.fn(
      () =>
        new Promise<HomePayload>((resolve) => {
          finish = resolve
        })
    )
    const get = createHomeCache(build)
    const requests = [get(), get()]
    expect(build).toHaveBeenCalledTimes(1)
    const first = payload()
    finish(first)
    const fresh = { ...first, ageMs: 0 }
    expect(await Promise.all(requests)).toEqual([fresh, fresh])
    jest.advanceTimersByTime(HOME_CACHE_MS)
    expect(await get()).toEqual({ ...first, ageMs: HOME_CACHE_MS })
    expect(build).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(1)
    const stale = { ...first, ageMs: HOME_CACHE_MS + 1 }
    expect(await Promise.all([get(), get()])).toEqual([stale, stale])
    expect(build).toHaveBeenCalledTimes(2)
    const next = payload()
    finish(next)
    await new Promise((resolve) => setImmediate(resolve))
    expect(await get()).toEqual({ ...next, ageMs: 0 })
  })

  it('shares a failed cold build and backs off for 30 seconds', async () => {
    const build = jest
      .fn(async () => payload())
      .mockRejectedValueOnce(new Error())
    const get = createHomeCache(build)
    await Promise.all(
      [get(), get()].map((p) => expect(p).rejects.toMatchObject({ code: 503 }))
    )
    jest.advanceTimersByTime(29999)
    await expect(get()).rejects.toMatchObject({ code: 503 })
    expect(build).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(1)
    expect((await get()).builtTime).toBe(Date.now())
  })

  it('waits for a rebuild after an idle hour instead of failing', async () => {
    const build = jest.fn(async () => payload())
    const get = createHomeCache(build)
    await get()
    jest.advanceTimersByTime(HOUR_MS + 1)
    expect((await get()).builtTime).toBe(Date.now())
    expect(build).toHaveBeenCalledTimes(2)
  })

  it('backs off after a background failure and stops serving after an hour while recovering', async () => {
    const build = jest.fn(async () => payload())
    const get = createHomeCache(build)
    const first = await get()
    build.mockRejectedValueOnce(new Error())
    jest.advanceTimersByTime(HOUR_MS)
    expect(await get()).toEqual({ ...first, ageMs: HOUR_MS })
    await new Promise((resolve) => setImmediate(resolve))
    jest.advanceTimersByTime(29999)
    await expect(get()).rejects.toMatchObject({ code: 503 })
    expect(build).toHaveBeenCalledTimes(2)
    jest.advanceTimersByTime(1)
    expect((await get()).builtTime).toBe(Date.now())
    expect(build).toHaveBeenCalledTimes(3)
  })
})

it('round trips shared contract references and trims longest tabs, movers, then featured', () => {
  const data: HomePayload = JSON.parse(
    JSON.stringify(limitHomePayload(payload()))
  )
  expect(Object.keys(data.contracts)).toHaveLength(5)
  expect(data.contracts[data.featured[0].contractId]).toBe(
    data.contracts[data.tabs[0].contractIds[0]]
  )
  expect(data.contracts[data.movers[0]]).toBe(
    data.contracts[data.tabs[1].contractIds[0]]
  )
  const trimOne = () =>
    limitHomePayload(data, Buffer.byteLength(JSON.stringify(data)) - 1)
  expect(trimOne().tabs[0].contractIds).toEqual(['a', 'd'])
  expect(data.contracts.e).toBeUndefined()
  expect(trimOne().tabs[0].contractIds).toEqual(['a'])
  expect(trimOne().contracts.a).toBeDefined()
  expect(trimOne().movers).toEqual(['c'])
  expect(data.tabs.every((t) => !t.contractIds.length)).toBe(true)
  expect(trimOne().featured).toHaveLength(2)
  expect(data.movers).toEqual([])
  expect(trimOne().featured).toHaveLength(1)
  expect(Object.keys(data.contracts)).toEqual(['a'])
})

it('warns and serves the last featured market even if it alone exceeds the limit', () => {
  const data = limitHomePayload(payload(), 1)
  expect(data.featured[0].contractId).toBe('a')
  expect(Object.keys(data.contracts)).toEqual(['a'])
  expect(log.warn).toHaveBeenCalled()
})
