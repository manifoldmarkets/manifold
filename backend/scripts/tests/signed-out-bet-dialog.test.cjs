// The reopened ticket itself, over the real market rules, with stand-ins for
// the two trade dialogs it opens:
// node --test backend/scripts/tests/signed-out-bet-dialog.test.cjs
const assert = require('node:assert/strict')
const { test, afterEach } = require('node:test')
const { JSDOM } = require('./runtime/node_modules/jsdom')
const React = require('react')
const { createRoot } = require('react-dom/client')
const { load } = require('./load-ts.cjs')
const { act } = React
const dom = new JSDOM('<body></body>', { url: 'https://manifold.markets/' })
global.window = dom.window
global.document = dom.window.document
global.IS_REACT_ACT_ENVIRONMENT = true

const random = load('common/src/util/random.ts', {})
const rules = load('common/src/signed-out-bet.ts', {
  './ab-test': load('common/src/ab-test.ts', { './util/random': random }),
})

const NOW = 1_800_000_000_000
const DAY = 86_400_000
const clock = { now: NOW }
// The real common/contract. The ticket only calls isMultiCpmm and
// tradingAllowed, which use nothing that file imports.
const contracts = load(
  'common/src/contract.ts',
  {
    'common/calculate': {},
    lodash: {},
    './calculate-cpmm': {},
    './envs/constants': {},
    './util/format': {},
    './util/time': {},
  },
  { Date: { now: () => clock.now } }
)

const market = (fields = {}) => ({
  id: 'c1',
  slug: 'will-it-rain',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  closeTime: NOW + DAY,
  isResolved: false,
  ...fields,
})
const rowBet = (fields = {}) => ({
  contractId: 'c1',
  location: 'contract table',
  createdTime: NOW - 42_000,
  outcome: 'NO',
  enrolled: true,
  forced: false,
  ...fields,
})
const MARKET_PAGE = '/[username]/[contractSlug]'

const mounted = []

// One reopened ticket. `contract` is what the fetch by id returns: undefined
// while it is loading, null if there is no such market.
function ticket(options = {}) {
  const state = {
    contract: 'contract' in options ? options.contract : market(),
    // What the live subscription has, once it differs from the fetched copy.
    live: undefined,
    hasLoaded: options.hasLoaded ?? true,
    router: options.router ?? { pathname: '/browse', query: {} },
    fetched: [],
    done: 0,
    events: [],
    // Props of the trade dialog on screen.
    dialog: undefined,
  }
  const dialog = (kind) => (props) => {
    state.dialog = props
    return React.createElement('div', {
      'data-dialog': kind,
      'data-contract': props.contract.id,
    })
  }
  const { ResumedBetDialog } = load(
    'web/components/bet/resumed-bet-dialog.tsx',
    {
      'common/contract': contracts,
      'common/signed-out-bet': rules,
      'next/router': { useRouter: () => state.router },
      react: React,
      'react/jsx-runtime': require('react/jsx-runtime'),
      'web/hooks/use-contract': {
        useContract: (id) => {
          state.fetched.push(id)
          return state.contract
        },
        useLiveContractWithStatus: (initial) => ({
          contract: state.live ?? initial,
          hasLoaded: state.hasLoaded,
        }),
      },
      'web/lib/service/analytics': {
        track: (name, properties) => {
          state.events.push({ name, ...properties })
          return Promise.resolve(true)
        },
      },
      './trade-ticket': { TradeDialog: dialog('answer') },
      './bet-dialog': {
        BetDialog: dialog('binary'),
        MultiBetDialog: dialog('multi'),
      },
    },
    {
      Date: { now: () => clock.now },
      window: {
        setTimeout: (run, delay) => (state.timer = { run, delay }),
        clearTimeout: () => (state.timer = undefined),
      },
    }
  )
  return { state, ResumedBetDialog }
}

async function mount(t, bet = rowBet(), { strict = false } = {}) {
  const element = document.createElement('div')
  document.body.appendChild(element)
  const root = createRoot(element)
  mounted.push(root)
  const tree = () => {
    // A new callback on every render, as the host passes.
    const content = React.createElement(t.ResumedBetDialog, {
      bet,
      onDone: () => t.state.done++,
    })
    return strict
      ? React.createElement(React.StrictMode, null, content)
      : content
  }
  const render = () => act(async () => root.render(tree()))
  await render()
  return {
    render,
    shown: () => element.querySelector('[data-dialog]')?.dataset.dialog,
    count: () => element.querySelectorAll('[data-dialog]').length,
  }
}

afterEach(async () => {
  clock.now = NOW
  await act(async () => mounted.splice(0).forEach((root) => root.unmount()))
  document.body.innerHTML = ''
})

test('a binary market reopens the ticket its row button opens, on the side that was pressed', async () => {
  const t = ticket({ hasLoaded: false })
  const view = await mount(t, rowBet({ location: 'browse card' }))
  assert.equal(view.shown(), 'binary')
  assert.deepEqual(t.state.fetched.slice(0, 1), ['c1'])
  assert.equal(t.state.dialog.contract, t.state.contract)
  assert.equal(t.state.dialog.open, true)
  // The bet placed from it reports the button that was pressed.
  assert.equal(t.state.dialog.trackingLocation, 'browse card')
  assert.equal(t.state.dialog.initialOutcome, 'NO')
  assert.deepEqual(t.state.events, [
    {
      name: rules.SIGNED_OUT_BET_RESUME_EVENT,
      contractId: 'c1',
      location: 'browse card',
      outcome: 'NO',
      forced: false,
      ms: 42_000,
    },
  ])

  // Closing the ticket is what ends it.
  assert.equal(t.state.done, 0)
  await act(async () => t.state.dialog.setOpen(true))
  assert.equal(t.state.done, 0)
  await act(async () => t.state.dialog.setOpen(false))
  assert.equal(t.state.done, 1)
})

test('a multiple choice market reopens its own ticket, on either mechanism', async () => {
  for (const mechanism of ['cpmm-multi-1', 'cpmm-multi-2']) {
    const contract = market({ mechanism, outcomeType: 'MULTIPLE_CHOICE' })
    const t = ticket({ contract })
    const view = await mount(t, rowBet({ outcome: undefined }))
    assert.equal(view.shown(), 'multi', mechanism)
    assert.equal(t.state.dialog.contract, contract)
    assert.equal(t.state.dialog.open, true)
    assert.equal(t.state.events.length, 1, mechanism)
    assert.equal(t.state.events[0].outcome, undefined)
    await act(async () => t.state.dialog.setOpen(false))
    assert.equal(t.state.done, 1)
  }
})

test('only a press that was part of the test is reported', async () => {
  // Rolled out to everyone: the remembered bet carries no test flags.
  const rolledOut = ticket()
  const view = await mount(
    rolledOut,
    rowBet({ enrolled: undefined, forced: undefined })
  )
  assert.equal(view.shown(), 'binary')
  assert.deepEqual(rolledOut.state.events, [])

  // A QA press says so.
  const forced = ticket()
  await mount(forced, rowBet({ forced: true }))
  assert.equal(forced.state.events.length, 1)
  assert.equal(forced.state.events[0].forced, true)
})

test('the ticket is reported once, however often it renders', async () => {
  const t = ticket()
  const view = await mount(t, rowBet(), { strict: true })
  await view.render()
  await view.render()
  assert.equal(view.count(), 1)
  assert.equal(t.state.events.length, 1)
  assert.equal(t.state.done, 0)
})

test('nothing shows while the market is loading', async () => {
  const t = ticket({ contract: undefined })
  const view = await mount(t)
  assert.equal(view.shown(), undefined)
  assert.equal(t.state.done, 0)
  assert.deepEqual(t.state.events, [])

  t.state.contract = market()
  await view.render()
  assert.equal(view.shown(), 'binary')
  assert.equal(t.state.events.length, 1)
})

test('a market that no longer exists is dropped', async () => {
  const t = ticket({ contract: null })
  const view = await mount(t)
  assert.equal(view.shown(), undefined)
  assert.ok(t.state.done > 0)
  assert.deepEqual(t.state.events, [])
})

test('a market that cannot be traded is dropped, unreported', async () => {
  for (const [why, contract] of [
    ['closed', market({ closeTime: NOW - 1 })],
    ['resolved', market({ isResolved: true, closeTime: NOW - DAY })],
    ['resolved early', market({ isResolved: true })],
    ['a poll', market({ mechanism: 'none', outcomeType: 'POLL' })],
    [
      'closed multiple choice',
      market({ mechanism: 'cpmm-multi-2', closeTime: NOW - 1 }),
    ],
    ['a mechanism with no ticket', market({ mechanism: 'something-else' })],
  ]) {
    const t = ticket({ contract })
    const view = await mount(t)
    assert.equal(view.shown(), undefined, why)
    assert.ok(t.state.done > 0, why)
    assert.deepEqual(t.state.events, [], why)
  }
  // No close time at all is open.
  const open = ticket({ contract: market({ closeTime: undefined }) })
  assert.equal((await mount(open)).shown(), 'binary')
})

test('the live market decides, not the copy that was fetched', async () => {
  // Fetched open, but it has closed since.
  const stale = ticket()
  stale.state.live = market({ closeTime: NOW - 1 })
  const staleView = await mount(stale)
  assert.equal(staleView.shown(), undefined)
  assert.ok(stale.state.done > 0)
  assert.deepEqual(stale.state.events, [])

  // It closes while the ticket is open: the ticket goes, reported once.
  const t = ticket()
  const view = await mount(t)
  assert.equal(view.shown(), 'binary')
  t.state.live = market({ isResolved: true })
  await view.render()
  assert.equal(view.shown(), undefined)
  assert.ok(t.state.done > 0)
  assert.equal(t.state.events.length, 1)
})

test('the market page already has a ticket for its own market', async () => {
  // Found by slug alone: a link with an old username still counts.
  for (const username of ['its-creator', 'an-old-username']) {
    const t = ticket({
      router: {
        pathname: MARKET_PAGE,
        query: { username, contractSlug: 'will-it-rain' },
      },
    })
    const view = await mount(t)
    assert.equal(view.shown(), undefined, username)
    assert.ok(t.state.done > 0, username)
    assert.deepEqual(t.state.events, [], username)
  }

  // Another market's page, and another kind of page with the same slug in
  // its address, have no ticket for this market.
  for (const router of [
    {
      pathname: MARKET_PAGE,
      query: { username: 'its-creator', contractSlug: 'another-market' },
    },
    {
      pathname: '/embed/[username]/[contractSlug]',
      query: { username: 'its-creator', contractSlug: 'will-it-rain' },
    },
    { pathname: '/browse', query: { contractSlug: 'will-it-rain' } },
  ]) {
    const t = ticket({ router })
    const view = await mount(t)
    assert.equal(view.shown(), 'binary', router.pathname)
    assert.equal(t.state.done, 0)
    assert.equal(t.state.events.length, 1)
  }
})

test('waits for live answers before consuming or reporting a pending answer', async () => {
  const contract = market({
    mechanism: 'cpmm-multi-2',
    outcomeType: 'MULTIPLE_CHOICE',
    answers: [],
  })
  for (const exists of [true, false]) {
    // The first copy can omit a new answer or retain a removed one.
    const initial = exists
      ? contract
      : { ...contract, answers: [{ id: 'new' }] }
    const t = ticket({ contract: initial, hasLoaded: false })
    const view = await mount(t, rowBet({ answerId: 'new' }))
    assert.equal(view.count(), 0)
    assert.equal(t.state.done, 0)
    assert.deepEqual(t.state.events, [])

    t.state.live = { ...contract, answers: exists ? [{ id: 'new' }] : [] }
    t.state.hasLoaded = true
    await view.render()
    assert.equal(t.state.timer, undefined)
    assert.equal(view.shown(), exists ? 'answer' : undefined)
    assert.equal(t.state.done, exists ? 0 : 1)
    assert.equal(t.state.events.length, exists ? 1 : 0)
  }
})

function waitingTicket(answers) {
  return ticket({
    contract: market({
      mechanism: 'cpmm-multi-2',
      outcomeType: 'MULTIPLE_CHOICE',
      answers,
    }),
    hasLoaded: false,
  })
}

async function timeOut(t) {
  assert.equal(t.state.timer?.delay, 5000)
  clock.now += t.state.timer.delay
  await act(async () => t.state.timer.run())
}

test('a stalled live fetch opens the pressed answer from the first copy after five seconds', async () => {
  const answer = { id: 'a' }
  const t = waitingTicket([answer])
  const view = await mount(t, rowBet({ answerId: 'a' }))
  assert.equal(view.count(), 0)
  await timeOut(t)
  assert.equal(view.shown(), 'answer')
  assert.equal(t.state.dialog.multiProps.answerToBuy, answer)
  assert.equal(t.state.events.length, 1)
  assert.equal(t.state.done, 0)
})

test('a stalled live fetch drops a missing or resolved answer after five seconds', async () => {
  for (const answers of [[], [{ id: 'a', resolution: 'NO' }]]) {
    const t = waitingTicket(answers)
    const view = await mount(t, rowBet({ answerId: 'a' }))
    assert.equal(t.state.done, 0)
    await timeOut(t)
    assert.equal(view.count(), 0)
    assert.equal(t.state.done, 1)
    assert.deepEqual(t.state.events, [])
  }
})

test('a persisted open answer cannot reopen a bet the fetched row has resolved', async () => {
  const t = waitingTicket([{ id: 'a', resolution: 'NO' }])
  t.state.live = { ...t.state.contract, answers: [{ id: 'a' }] }
  const view = await mount(t, rowBet({ answerId: 'a' }))
  await timeOut(t)
  assert.equal(view.count(), 0)
  assert.deepEqual(t.state.events, [])
  assert.equal(t.state.done, 1)
})

test('a new answer missing from the persisted copy opens from the fetched row on timeout', async () => {
  const answer = { id: 'a' }
  const t = waitingTicket([answer])
  t.state.live = { ...t.state.contract, answers: [] }
  const view = await mount(t, rowBet({ answerId: 'a' }))
  assert.equal(view.count(), 0)
  await timeOut(t)
  assert.equal(view.shown(), 'answer')
  assert.equal(t.state.dialog.multiProps.answerToBuy, answer)
  assert.equal(t.state.events.length, 1)
  assert.equal(t.state.done, 0)
})

test('a stalled batch uses the fetched row until a newer broadcast arrives', async () => {
  const contract = market({ lastUpdatedTime: NOW })
  const t = ticket({ contract, hasLoaded: false })
  t.state.live = market({ lastUpdatedTime: NOW - 1 })
  const view = await mount(t)
  assert.equal(t.state.dialog.contract, contract)

  t.state.live = market({ lastUpdatedTime: NOW })
  await view.render()
  assert.equal(t.state.dialog.contract, contract)

  t.state.live = market({ lastUpdatedTime: NOW + 1 })
  await view.render()
  assert.equal(t.state.dialog.contract, t.state.live)
  assert.equal(t.state.events.length, 1)

  t.state.hasLoaded = true
  t.state.live = market({ lastUpdatedTime: NOW - 1 })
  await view.render()
  assert.equal(t.state.dialog.contract, t.state.live)
})

test('a broadcast resolving the pressed answer during a stalled batch cancels the ticket', async () => {
  const t = waitingTicket([{ id: 'a' }])
  const view = await mount(t, rowBet({ answerId: 'a' }))
  t.state.live = {
    ...t.state.contract,
    lastUpdatedTime: NOW,
    answers: [{ id: 'a', resolution: 'NO' }],
  }
  await view.render()
  await timeOut(t)
  assert.equal(view.count(), 0)
  assert.equal(t.state.dialog, undefined)
  assert.deepEqual(t.state.events, [])
  assert.equal(t.state.done, 1)
})

test('a pending bet that expires while waiting never opens or reports', async () => {
  for (const live of [true, false]) {
    const t = waitingTicket([{ id: 'a' }])
    const createdTime = clock.now - rules.PENDING_BET_TTL_MS + 1000
    const view = await mount(t, rowBet({ answerId: 'a', createdTime }))
    if (live) {
      clock.now += 1000
      t.state.hasLoaded = true
      await view.render()
    } else await timeOut(t)
    assert.equal(view.count(), 0)
    assert.equal(t.state.done, 1)
    assert.deepEqual(t.state.events, [])
  }
})

test('expiry prevents opening a late binary ticket but leaves an open one alone', async () => {
  const open = ticket()
  const view = await mount(open)
  clock.now += rules.PENDING_BET_TTL_MS
  await view.render()
  assert.equal(view.shown(), 'binary')
  const late = ticket()
  assert.equal((await mount(late)).count(), 0)
  assert.equal(late.state.done, 1)
  assert.deepEqual(late.state.events, [])
})

test('reopens the requested answer and skips a removed or resolved answer', async () => {
  const answers = [{ id: 'a' }, { id: 'b' }, { id: 'c', resolution: 'NO' }]
  const contract = market({
    mechanism: 'cpmm-multi-2',
    outcomeType: 'MULTIPLE_CHOICE',
    answers,
  })
  const t = ticket({ contract })
  const view = await mount(t, rowBet({ answerId: 'b', outcome: 'YES' }))
  assert.equal(view.shown(), 'answer')
  assert.equal(t.state.dialog.multiProps.answerToBuy, answers[1])
  assert.equal(t.state.dialog.initialOutcome, 'YES')
  for (const answerId of ['c', 'gone']) {
    const other = await mount(ticket({ contract }), rowBet({ answerId }))
    assert.equal(other.count(), 0)
  }
})
