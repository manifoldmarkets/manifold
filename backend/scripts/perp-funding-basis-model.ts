// Models moving perp funding from a charge on margin to a charge on position
// value, market by market, before the bulk switch. Funding, liquidation
// and ADL use the common engine. For comparison, the former split gives
// the house share back to receivers. This script reads public data only
// (the public API and each market page) and writes nothing to Manifold.
//
//   npx ts-node perp-funding-basis-model.ts pull <dir>
//   npx ts-node perp-funding-basis-model.ts report <dir> [--sharpe 0.5] [--json <file>]
//
// The recommended settings follow one rule for every market, so they can be
// argued about as a rule rather than as 26 numbers:
//
//   leverage cap   largest standard step <= 1 / (2 * daily sigma): a max-
//                  leverage position liquidates on a two-sigma day, not on noise
//   funding cap    (target Sharpe) * annual sigma / I(2): at a 2:1 crowd the
//                  crowded side pays that many Sharpe units of carry a year, so
//                  only a trader with a real edge stays on the crowded side
//
// Both scale with sigma, so together they give every max-leverage payer the
// same runway at the cap: 1 / (L * cap per day) = I(2) * 2 * sqrt(365) / S
// days, about 38 days at S = 0.5 and k = 1, whatever the asset.
//
// Drift is reported but not used: over the windows available most estimates
// have |t| < 1.5, and a cap built on them would be built on noise.

import * as fs from 'fs'
import * as path from 'path'
import { sumBy } from 'lodash'

import {
  PerpState,
  applyADL,
  applyFundingWithSolvency,
  applyNotionalFundingWithSolvency,
  computeFundingRate,
  getLeverage,
  getPerpOpenInterest,
  getPerpOpenUnits,
  getPositionValue,
  getUnrealizedEquity,
  imbalance,
  liquidationPrice,
  processLiquidations,
} from 'common/perps/amm'
import { PerpDirection, PerpPosition } from 'common/perps/position'

const API = 'https://api.manifold.markets'
const HOUR = 3_600_000
const DAY = 24 * HOUR
const YEAR = 365 * DAY
const LEVERAGE_STEPS = [1, 2, 3, 5, 10, 15, 20, 25, 50, 100]
const MIN_CAP_PER_YEAR = 0.1
const TARGET_RATIO = 2

type PricePoint = { ts: number; price: number }
type Snapshot = {
  pulledAt: number
  contract: {
    id: string
    slug: string
    url: string
    oraclePrice: number
    poolLong: number
    poolShort: number
    maxLeverage: number
    oracleFeedId?: string
  }
  config: {
    maxFundingRate: number | null
    fundingSensitivity: number | null
    fundingPeriodMs: number | null
  }
  positions: PerpPosition[]
  daily: PricePoint[]
  hourly: PricePoint[]
}

// ---------------------------------------------------------------- pull

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const getJson = async <T>(p: string): Promise<T> => {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(API + p, {
      headers: { 'user-agent': 'perp-model' },
    })
    if (res.ok) return (await res.json()) as T
    await sleep(1000 * (attempt + 1))
  }
  throw new Error(`GET ${p} failed`)
}

// The public market object omits the funding config, but the market page's
// server-rendered props carry the whole contract. Take each field from the
// occurrence nearest this contract's id, so a related market embedded in the
// same page cannot be read by mistake.
const readPageConfig = async (url: string, contractId: string) => {
  const html = await (
    await fetch(url, { headers: { 'user-agent': 'perp-model' } })
  ).text()
  const data =
    html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1] ??
    ''
  const anchor = data.indexOf(`"id":"${contractId}"`)
  const field = (key: string) => {
    const re = new RegExp(`"${key}":([0-9.eE+-]+)`, 'g')
    let best: number | null = null
    let bestDistance = Infinity
    for (let m = re.exec(data); m; m = re.exec(data)) {
      const distance = Math.abs(m.index - anchor)
      if (distance < bestDistance) {
        best = Number(m[1])
        bestDistance = distance
      }
    }
    return best
  }
  return {
    maxFundingRate: field('maxFundingRate'),
    fundingSensitivity: field('fundingSensitivity'),
    fundingPeriodMs: field('fundingPeriodMs'),
  }
}

const pull = async (dir: string) => {
  fs.mkdirSync(dir, { recursive: true })
  const now = Date.now()
  const list = await getJson<{ id: string }[]>(
    '/v0/search-markets?term=&contractType=PERP&limit=100&filter=open'
  )
  for (const { id } of list) {
    const contract = await getJson<Snapshot['contract']>(`/v0/market/${id}`)
    const positions = await getJson<PerpPosition[]>(
      `/v0/get-perp-positions?contractId=${id}`
    )
    const feed = contract.oracleFeedId
      ? encodeURIComponent(contract.oracleFeedId)
      : undefined
    const daily = feed
      ? await getJson<PricePoint[]>(
          `/v0/get-oracle-price-series?feedId=${feed}&since=${
            now - 365 * DAY
          }&bucketSeconds=86400&limit=5000`
        )
      : []
    const hourly = feed
      ? await getJson<PricePoint[]>(
          `/v0/get-oracle-price-series?feedId=${feed}&since=${
            now - 30 * DAY
          }&bucketSeconds=3600&limit=5000`
        )
      : []
    const config = await readPageConfig(contract.url, contract.id)
    const snapshot: Snapshot = {
      pulledAt: now,
      contract,
      config,
      positions,
      daily,
      hourly,
    }
    fs.writeFileSync(
      path.join(dir, `${contract.slug}.json`),
      JSON.stringify(snapshot)
    )
    console.log(contract.slug, positions.length, JSON.stringify(config))
    await sleep(250)
  }
}

// ---------------------------------------------------------------- statistics

const volatility = (points: PricePoint[]) => {
  const rets: { r: number; dt: number }[] = []
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1].price
    const b = points[i].price
    const dt = points[i].ts - points[i - 1].ts
    if (a > 0 && b > 0 && dt > 0) rets.push({ r: Math.log(b / a), dt })
  }
  if (rets.length < 10) return undefined
  const span = rets.reduce((s, x) => s + x.dt, 0)
  const muPerMs = rets.reduce((s, x) => s + x.r, 0) / span
  const varPerMs =
    rets.reduce((s, x) => s + (x.r - muPerMs * x.dt) ** 2 / x.dt, 0) /
    (rets.length - 1)
  const sigmaDay = Math.sqrt(varPerMs * DAY)
  return {
    sigmaDay,
    sigmaYear: sigmaDay * Math.sqrt(365),
    driftYear: muPerMs * YEAR,
    driftT: (muPerMs * span) / Math.sqrt(varPerMs * span),
    days: span / DAY,
  }
}

// ---------------------------------------------------------------- book math

const units = (p: PerpPosition) => p.size / p.entryPrice
const sideOf = (state: PerpState, d: PerpDirection) =>
  state.positions.filter((p) => p.direction === d && p.size > 0)
const markNotional = (ps: PerpPosition[], price: number) =>
  ps.reduce((s, p) => s + units(p) * price, 0)
const valueOf = (ps: PerpPosition[], price: number) =>
  ps.reduce((s, p) => s + getPositionValue(p, price), 0)
const key = (p: PerpPosition) => `${p.userId}:${p.direction}`

type Rule = {
  basis: 'margin' | 'notional' | 'former-split'
  maxFundingRate: number
  k: number
}

// Only the historical comparison redistributes the house share. The pool
// already contains the full collection, so only receiver margins change.
const restoreFormerSplit = (
  state: PerpState,
  receiver: PerpDirection,
  house: number
): PerpState => {
  const totalUnits = getPerpOpenUnits(state.positions)[receiver]
  if (!(house > 0) || !(totalUnits > 0)) return state
  return {
    pool: state.pool,
    positions: state.positions.map((p) => {
      if (p.direction !== receiver || !(p.size > 0)) return p
      const costBasis = p.costBasis + house * (units(p) / totalUnits)
      const leverage = getLeverage(p.size, costBasis)
      return {
        ...p,
        costBasis,
        leverage,
        liquidationPrice: liquidationPrice(p.direction, p.entryPrice, leverage),
      }
    }),
  }
}

const rateFor = (state: PerpState, rule: Rule) => {
  if (rule.basis === 'margin') {
    const oi = getPerpOpenInterest(state.positions)
    return computeFundingRate(oi.long, oi.short, rule.k, rule.maxFundingRate)
  }
  const u = getPerpOpenUnits(state.positions)
  return computeFundingRate(u.long, u.short, rule.k, rule.maxFundingRate)
}

type StepTally = {
  paid: number
  house: number
  moved: number
  fundingLiquidations: number
  fundingCloses: number
  closePayouts: number
}

const fundOnce = (
  state: PerpState,
  price: number,
  rule: Rule
): { state: PerpState; tally: StepTally; rate: number } => {
  const rate = rateFor(state, rule)
  const tally: StepTally = {
    paid: 0,
    house: 0,
    moved: 0,
    fundingLiquidations: 0,
    fundingCloses: 0,
    closePayouts: 0,
  }
  if (rate === 0) return { state, tally, rate }
  const receiver: PerpDirection = rate > 0 ? 'short' : 'long'
  if (rule.basis !== 'margin') {
    const funded = applyNotionalFundingWithSolvency(state, rate, price)
    // Liquidation dust stays on the paying side and is not a funding charge.
    tally.paid =
      sumBy(funded.changes, (c) => ('charge' in c ? c.charge : 0)) +
      sumBy(funded.closed, (c) => c.charge)
    tally.moved = sumBy(funded.changes, (c) => ('credit' in c ? c.credit : 0))
    tally.house = Math.max(0, tally.paid - tally.moved)
    tally.fundingLiquidations = funded.liquidated.length
    tally.fundingCloses = funded.closed.length
    tally.closePayouts = sumBy(funded.closed, (c) => c.payout)
    if (rule.basis === 'former-split') {
      const next = restoreFormerSplit(funded.state, receiver, tally.house)
      return {
        state: next,
        tally: { ...tally, house: 0, moved: tally.paid },
        rate,
      }
    }
    return { state: funded.state, tally, rate }
  }

  const next = applyFundingWithSolvency(state, rate, price).state
  const after = new Map(next.positions.map((p) => [key(p), p]))
  for (const p of state.positions) {
    if (!(p.size > 0)) continue
    const q = after.get(key(p))
    const before = getPositionValue(p, price)
    if (p.direction === receiver) {
      tally.moved += (q ? getPositionValue(q, price) : 0) - before
    } else if (!q) {
      tally.fundingCloses++
    } else if (!(q.size > 0)) {
      tally.fundingLiquidations++
    }
  }
  const escrowDrop = state.pool.L + state.pool.S - (next.pool.L + next.pool.S)
  tally.closePayouts = Math.max(escrowDrop, 0)
  // Mana is conserved at a fixed price: what traders lose in value, net of
  // payouts they received, the house gains, and the reverse.
  const wealth = (s: PerpState) =>
    valueOf(
      s.positions.filter((p) => p.size > 0),
      price
    )
  tally.house = wealth(state) - wealth(next) - escrowDrop
  tally.paid = tally.moved + tally.house
  return { state: next, tally, rate }
}

const moveOracle = (state: PerpState, price: number) => {
  const liq = processLiquidations(state, price)
  const adl = applyADL(liq.state, price)
  return { state: adl.state, liquidated: liq.liquidated.length }
}

type RunResult = {
  paid: number
  house: number
  moved: number
  fundingLiquidations: number
  fundingCloses: number
  closePayouts: number
  priceLiquidations: number
  endRatio: number
  error?: string
}

const run = (
  start: PerpState,
  prices: number[],
  stepMs: number,
  periodMs: number,
  rule: Rule
): RunResult => {
  let state = start
  const out: RunResult = {
    paid: 0,
    house: 0,
    moved: 0,
    fundingLiquidations: 0,
    fundingCloses: 0,
    closePayouts: 0,
    priceLiquidations: 0,
    endRatio: NaN,
  }
  const stepsPerPeriod = Math.max(1, Math.round(periodMs / stepMs))
  try {
    for (let i = 1; i < prices.length; i++) {
      if (prices[i] !== prices[i - 1]) {
        const moved = moveOracle(state, prices[i])
        state = moved.state
        out.priceLiquidations += moved.liquidated
      }
      if (i % stepsPerPeriod === 0) {
        const f = fundOnce(state, prices[i], rule)
        state = f.state
        out.moved += f.tally.moved
        out.paid += f.tally.paid
        out.house += f.tally.house
        out.fundingLiquidations += f.tally.fundingLiquidations
        out.fundingCloses += f.tally.fundingCloses
        out.closePayouts += f.tally.closePayouts
      }
    }
  } catch (e) {
    out.error = e instanceof Error ? e.message : String(e)
  }
  const u = getPerpOpenUnits(state.positions)
  out.endRatio =
    Math.max(u.long, u.short) / Math.max(Math.min(u.long, u.short), 1e-12)
  return out
}

// ---------------------------------------------------------------- report

const stepDown = (x: number, steps: number[]) =>
  [...steps].reverse().find((s) => s <= x) ?? steps[0]
const roundCap = (x: number) =>
  Math.max(MIN_CAP_PER_YEAR, Math.round(x * 20) / 20)
const pct = (x: number, digits = 1) =>
  Number.isFinite(x) ? `${(x * 100).toFixed(digits)}%` : '-'
const mana = (x: number) =>
  Number.isFinite(x) ? `M$${Math.round(x).toLocaleString('en-US')}` : '-'

type MarketModel = ReturnType<typeof modelMarket>

const modelMarket = (snap: Snapshot, sharpe: number) => {
  const c = snap.contract
  const k = snap.config.fundingSensitivity ?? 1
  const periodMs =
    snap.config.fundingPeriodMs && snap.config.fundingPeriodMs >= HOUR
      ? snap.config.fundingPeriodMs
      : HOUR
  const periodsPerYear = YEAR / periodMs
  const capMarginYear = (snap.config.maxFundingRate ?? NaN) * periodsPerYear
  const price = c.oraclePrice
  const state: PerpState = {
    pool: { L: c.poolLong, S: c.poolShort },
    positions: snap.positions
      .filter((p) => p.size > 0)
      .map((p) => ({ ...p, contractId: c.id })),
  }
  const vol = volatility(snap.daily) ?? volatility(snap.hourly)
  const longs = sideOf(state, 'long')
  const shorts = sideOf(state, 'short')
  const oiMarkLong = markNotional(longs, price)
  const oiMarkShort = markNotional(shorts, price)

  const marginRule: Rule = {
    basis: 'margin',
    maxFundingRate: snap.config.maxFundingRate ?? 0,
    k,
  }
  const rateMargin = rateFor(state, marginRule)
  const payerSide: PerpDirection | undefined =
    rateMargin > 0 ? 'long' : rateMargin < 0 ? 'short' : undefined
  const payers = payerSide === 'long' ? longs : shorts
  const receivers = payerSide === 'long' ? shorts : longs
  const payerLeverage =
    markNotional(payers, price) / Math.max(valueOf(payers, price), 1e-9)
  const receiverLeverage =
    markNotional(receivers, price) / Math.max(valueOf(receivers, price), 1e-9)
  // Today's charge is |f| of value, so per unit of exposure it is |f| / leverage.
  const payerCostPerExposureYear =
    (Math.abs(rateMargin) / Math.max(payerLeverage, 1e-9)) * periodsPerYear

  const levRecommended = vol
    ? Math.min(c.maxLeverage, stepDown(1 / (2 * vol.sigmaDay), LEVERAGE_STEPS))
    : c.maxLeverage
  const capSharpeYear = vol
    ? (sharpe * vol.sigmaYear) / imbalance(TARGET_RATIO, k)
    : NaN
  const capRecommendedYear = roundCap(capSharpeYear)
  const capEqualFlowYear = capMarginYear / Math.max(payerLeverage, 1e-9)
  const runwayDays = (lev: number, capYear: number) =>
    1 / (lev * (capYear / 365))

  const notionalRule: Rule = {
    basis: 'notional',
    maxFundingRate: capRecommendedYear / periodsPerYear,
    k,
  }
  const formerRule: Rule = { ...notionalRule, basis: 'former-split' }
  const rateNotional = rateFor(state, notionalRule)
  const oiMarkReceiver = rateNotional < 0 ? oiMarkLong : oiMarkShort
  // Annualize the first payment so equity caps affect both comparisons.
  const first = run(state, [price, price], periodMs, periodMs, notionalRule)
  const annualYield = (credit: number) =>
    !first.error && oiMarkReceiver > 0
      ? (credit / oiMarkReceiver) * periodsPerYear
      : NaN
  const receiverYieldPeerYear = annualYield(first.paid)
  const receiverYieldHouseYear = annualYield(first.moved)

  // 30 days, flat price: what funding alone does to today's book.
  const steps = (30 * DAY) / HOUR
  const flat = Array.from({ length: steps + 1 }, () => price)
  // The last 30 days of hourly marks, replayed as returns from today's price.
  const hist = snap.hourly.filter((p) => p.price > 0)
  const replay =
    hist.length > 24
      ? hist.map((p) => (price * p.price) / hist[0].price)
      : undefined

  const flatMargin = run(state, flat, HOUR, periodMs, marginRule)
  // Preserve the original report keys so saved comparisons remain readable.
  const flatNotional = run(state, flat, HOUR, periodMs, formerRule)
  const flatHouse = run(state, flat, HOUR, periodMs, notionalRule)
  const histMargin = replay && run(state, replay, HOUR, periodMs, marginRule)
  const histNotional = replay && run(state, replay, HOUR, periodMs, formerRule)
  const histHouse = replay && run(state, replay, HOUR, periodMs, notionalRule)

  // The holders the switch changes most: payers, largest exposure first.
  const holders = payers
    .map((p) => {
      const n = units(p) * price
      const v = getPositionValue(p, price)
      const nowPerDay = Math.abs(rateMargin) * v * (DAY / periodMs)
      const newPerDay = Math.min(
        Math.abs(rateNotional) * n * (DAY / periodMs),
        v
      )
      return {
        userId: p.userId,
        direction: p.direction,
        exposure: n,
        leverage: v > 0 ? n / v : Infinity,
        inProfit: getUnrealizedEquity(p, price) > 0,
        nowPerDay,
        newPerDay,
        // Funding stops at the position's value, not its cost basis.
        valueDays: newPerDay > 0 ? v / newPerDay : Infinity,
      }
    })
    .sort((a, b) => b.exposure - a.exposure)

  return {
    slug: c.slug,
    periodMs,
    k,
    maxLeverage: c.maxLeverage,
    vol,
    holdersLong: longs.length,
    holdersShort: shorts.length,
    oiMarkLong,
    oiMarkShort,
    netExposure: oiMarkLong - oiMarkShort,
    houseTwoSigmaDay: vol
      ? Math.abs(oiMarkLong - oiMarkShort) * 2 * vol.sigmaDay
      : NaN,
    payerSide,
    payerLeverage,
    receiverLeverage,
    capMarginYear,
    rateMarginYear: rateMargin * periodsPerYear,
    payerCostPerExposureYear,
    capEqualFlowYear,
    capSharpeYear,
    capRecommendedYear,
    levRecommended,
    rateNotionalYear: rateNotional * periodsPerYear,
    runwayAtCapDays: runwayDays(levRecommended, capRecommendedYear),
    runwayAtCapCurrentLevDays: runwayDays(c.maxLeverage, capRecommendedYear),
    maxFundingRateNotional: notionalRule.maxFundingRate,
    receiverYieldPeerYear,
    receiverYieldHouseYear,
    flatMargin,
    flatNotional,
    flatHouse,
    histMargin,
    histNotional,
    histHouse,
    holders,
  }
}

const report = (
  dir: string,
  sharpe: number,
  jsonOut?: string,
  planOut?: string
) => {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f !== 'index.json')
  const models: MarketModel[] = files
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
    .map((s: Snapshot) => modelMarket(s, sharpe))
    .sort((a, b) => (b.houseTwoSigmaDay || 0) - (a.houseTwoSigmaDay || 0))

  const lines: string[] = []
  const row = (cells: (string | number)[]) =>
    lines.push(`| ${cells.join(' | ')} |`)
  lines.push(`Target Sharpe at a ${TARGET_RATIO}:1 crowd: ${sharpe}`, '')
  lines.push('## Settings')
  row([
    'market',
    'sigma/day',
    'drift/yr (t)',
    'max lev now (sigma rule, not applied)',
    'cap now (of margin/yr)',
    'cap rec (of value/yr)',
    'equal-flow cap',
    'runway at cap, rec lev',
    'runway at cap, lev now',
  ])
  row(Array(9).fill('---'))
  for (const m of models)
    row([
      m.slug,
      pct(m.vol?.sigmaDay ?? NaN),
      m.vol ? `${pct(m.vol.driftYear, 0)} (${m.vol.driftT.toFixed(1)})` : '-',
      `${m.maxLeverage} -> ${m.levRecommended}`,
      pct(m.capMarginYear, 0),
      pct(m.capRecommendedYear, 0),
      pct(m.capEqualFlowYear, 1),
      `${m.runwayAtCapDays.toFixed(0)}d`,
      `${m.runwayAtCapCurrentLevDays.toFixed(0)}d`,
    ])
  lines.push('', '## Today vs the switch, on the current book')
  row([
    'market',
    'payer',
    'net exposure',
    'house 2-sigma day',
    'payer / receiver lev',
    'rate now (of margin/yr)',
    'payers pay per exposure now',
    'rate new (of value/yr)',
  ])
  row(Array(8).fill('---'))
  for (const m of models)
    row([
      m.slug,
      m.payerSide ?? '-',
      mana(m.netExposure),
      mana(m.houseTwoSigmaDay),
      `${m.payerLeverage.toFixed(1)} / ${m.receiverLeverage.toFixed(1)}`,
      pct(m.rateMarginYear, 0),
      pct(m.payerCostPerExposureYear, 1),
      pct(m.rateNotionalYear, 1),
    ])
  const sim = (r: RunResult | undefined) =>
    r
      ? r.error
        ? `error: ${r.error}`
        : `paid ${mana(r.paid)}: ${mana(r.moved)} to receivers, ${mana(
            r.house
          )} to house; ${r.fundingLiquidations} liq + ${
            r.fundingCloses
          } closed by funding; ${r.priceLiquidations} liq by price`
      : '-'
  lines.push(
    '',
    '## Receivers and the house',
    '',
    'Receivers earn the funding rate on their own position value, up to',
    'the amount collected. The house keeps any excess in the receiving pool.',
    'The former split gave receivers the full collection.',
    ''
  )
  row([
    'market',
    'receiver yield/yr, former split',
    'receiver yield/yr, current rule',
    'house funding/30d today',
    'house/30d former split',
    'house/30d current rule',
  ])
  row(Array(6).fill('---'))
  for (const m of models)
    row([
      m.slug,
      pct(m.receiverYieldPeerYear, 0),
      pct(m.receiverYieldHouseYear, 1),
      mana(m.flatMargin.house),
      mana(m.flatNotional.house),
      mana(m.flatHouse.house),
    ])
  const total = (pick: (m: MarketModel) => number) =>
    models.reduce((sum, m) => sum + (Number.isFinite(pick(m)) ? pick(m) : 0), 0)
  row([
    '**all markets**',
    '',
    '',
    `**${mana(total((m) => m.flatMargin.house))}**`,
    `**${mana(total((m) => m.flatNotional.house))}**`,
    `**${mana(total((m) => m.flatHouse.house))}**`,
  ])
  row([
    '**to receivers, 30d**',
    '',
    '',
    `**${mana(total((m) => m.flatMargin.moved))}**`,
    `**${mana(total((m) => m.flatNotional.moved))}**`,
    `**${mana(total((m) => m.flatHouse.moved))}**`,
  ])
  for (const [title, pick] of [
    [
      'flat price',
      (m: MarketModel) => [m.flatMargin, m.flatNotional, m.flatHouse],
    ],
    [
      'the last 30 days of prices',
      (m: MarketModel) => [m.histMargin, m.histNotional, m.histHouse],
    ],
  ] as const) {
    lines.push('', `## 30 days at ${title}, book frozen (no new trades)`)
    row(['market', 'today', 'former split', 'current rule'])
    row(Array(4).fill('---'))
    for (const m of models) row([m.slug, ...pick(m).map(sim)])
  }
  lines.push('', '## Largest payers per market (new rule, flat price)')
  for (const m of models) {
    const top = m.holders.slice(0, 5)
    if (top.length === 0) continue
    lines.push(`### ${m.slug}`)
    row([
      'exposure',
      'leverage',
      'in profit',
      'pays/day now',
      'pays/day new',
      'value lasts',
    ])
    row(Array(6).fill('---'))
    for (const h of top)
      row([
        mana(h.exposure),
        `${h.leverage.toFixed(1)}x`,
        h.inProfit ? 'yes' : 'no',
        mana(h.nowPerDay),
        mana(h.newPerDay),
        Number.isFinite(h.valueDays) ? `${h.valueDays.toFixed(0)}d` : '-',
      ])
  }
  console.log(lines.join('\n'))
  if (jsonOut) {
    // Holder ids stay out of the shared output; only the aggregates leave.
    const shareable = models.map(({ holders, ...m }) => ({
      ...m,
      payersModelled: holders.length,
    }))
    fs.writeFileSync(jsonOut, JSON.stringify(shareable, null, 1))
  }
  if (planOut) {
    // The console's plan import reads this: slug basis cap%/yr [leverage].
    // Tod 12/15: funding only, so leverage is left out and stays as it is.
    const plan = [
      `# Funding caps, target Sharpe ${sharpe}. Review before applying.`,
      ...models.map(
        (m) => `${m.slug} notional ${+(m.capRecommendedYear * 100).toFixed(2)}`
      ),
    ]
    fs.writeFileSync(planOut, plan.join('\n') + '\n')
  }
}

const main = async () => {
  const [mode, dir, ...rest] = process.argv.slice(2)
  if (!dir)
    throw new Error(
      'usage: pull <dir> | report <dir> [--sharpe x] [--json file] [--plan file]'
    )
  if (mode === 'pull') return pull(dir)
  const flag = (name: string) => {
    const i = rest.indexOf(name)
    return i >= 0 ? rest[i + 1] : undefined
  }
  const sharpe = Number(flag('--sharpe') ?? 0.5)
  if (!(sharpe > 0)) throw new Error('--sharpe must be positive')
  report(dir, sharpe, flag('--json'), flag('--plan'))
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
