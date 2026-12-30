// Real rollout, dialog routing, and return tracker. Replace only the visual
// steps and the network boundary, so no purchase or user write can escape.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { JSDOM } = require('./runtime/node_modules/jsdom')
const React = require('react')
const { act, createElement: h } = React
const { createRoot } = require('react-dom/client')
const { load } = require('./load-ts.cjs')
const dom = new JSDOM('<body></body>', {
  url: 'https://manifold.markets/',
  pretendToBeVisual: true,
})
global.window = dom.window
global.document = dom.window.document
global.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = () => ({ matches: false })

const { chooseMarketExample, marketShortcut } = load(
  'web/components/onboarding/market-tip.ts',
  {
    'common/contract': {},
    'common/welcome-picks': {},
    'web/lib/welcome-rollout': {},
  },
  { document, window }
)

function feedRow(parent, id, rank, top, sibling = false) {
  const row = document.createElement('div')
  row.dataset.welcomeRow = ''
  const question = document.createElement('a')
  question.dataset.welcomeMarket = id
  question.dataset.welcomeRank = String(rank)
  row.append(question)
  const bet = document.createElement('button')
  bet.dataset.welcomeTip = 'discover'
  const hidden = bet.cloneNode()
  const actions = sibling ? row : question
  actions.append(hidden, bet)
  question.getBoundingClientRect = bet.getBoundingClientRect = () => ({
    top,
    bottom: top + 40,
    width: 200,
    height: 40,
    left: 10,
    right: 210,
  })
  parent.append(row)
  return { question, bet, row }
}

test('the shortcut belongs to the selected question across nested and sibling layouts', (t) => {
  const feed = document.createElement('div')
  document.body.append(feed)
  t.after(() => feed.remove())
  const first = feedRow(feed, 'other', 4, 100)
  const missing = feedRow(feed, 'no-action', 0, 160)
  missing.bet.remove()
  const disabled = feedRow(feed, 'disabled', 0, 210)
  disabled.bet.disabled = true
  const target = feedRow(feed, 'moon', 1, 260, true)
  const { example } = chooseMarketExample(false)
  assert.equal(example.question, target.question)
  assert.equal(marketShortcut(example), target.bet)
  feed.prepend(target.row)
  assert.equal(marketShortcut(example), target.bet)
  target.question.dataset.welcomeMarket = 'different'
  assert.equal(marketShortcut(example), undefined)
  target.row.remove()
  assert.equal(marketShortcut(example), undefined)
  assert.equal(marketShortcut(chooseMarketExample(false).example), first.bet)
})

test('prefer an in-view pair, only offer a nearby fallback on first load, never jump to a distant row', (t) => {
  const feed = document.createElement('div')
  document.body.append(feed)
  t.after(() => feed.remove())
  feedRow(feed, 'far', 0, 3 * window.innerHeight)
  assert.equal(chooseMarketExample(true), undefined)
  const next = feedRow(feed, 'near', 0, window.innerHeight + 10)
  assert.equal(chooseMarketExample(false), undefined)
  const initial = chooseMarketExample(true)
  assert.equal(initial.inView, false)
  assert.equal(initial.example.question, next.question)
  const visible = feedRow(feed, 'visible', 4, 100)
  assert.equal(chooseMarketExample(true).example.question, visible.question)
  visible.row.setAttribute('inert', '')
  assert.equal(chooseMarketExample(false), undefined)
})

const day = 86400000
const common = load('common/src/onboarding.ts', {
  './ab-test': load('common/src/ab-test.ts', {
    './util/random': load('common/src/util/random.ts', {}),
  }),
  './util/time': { DAY_MS: day },
})
const start = '2026-12-01T00:00:00Z'
const config = {
  NEXT_PUBLIC_WELCOME_INTRO: '1',
  NEXT_PUBLIC_WELCOME_PRACTICE: '1',
  NEXT_PUBLIC_WELCOME_TIPS: '1',
  NEXT_PUBLIC_WELCOME_AB_START: start,
}
function rollout(env) {
  return load(
    'web/lib/welcome-rollout.ts',
    { 'common/envs/constants': { ENV: 'PROD' }, 'common/onboarding': common },
    { process: { env } }
  )
}
test('production defaults off and flags can be staged independently', () => {
  const { welcome, showAnswerFormats } = rollout({})
  assert.equal(welcome.intro, false)
  assert.equal(showAnswerFormats, false)
  const active = rollout(config).welcome
  assert.equal(active.counters, false)
  assert.equal(active.start, Date.parse(start))
  assert.equal(
    rollout({ ...config, NEXT_PUBLIC_WELCOME_TIPS: '0' }).welcome.start,
    undefined
  )
})

const step = (label, onClick) => h('button', { onClick }, label)
const user = { id: 'owner', createdTime: Date.parse(start) }
const state = {
  account: null,
  now: user.createdTime,
  active: true,
  visible: true,
  path: '/home',
}
const events = []
const writes = []
const shared = {
  react: React,
  'react/jsx-runtime': require('react/jsx-runtime'),
  'common/onboarding': common,
  'web/hooks/use-user': {
    usePrivateUser: () => state.account,
    useUser: () => user,
    useIsAuthorized: () => state.active,
  },
  'web/hooks/use-ab-test': {
    isABTestAssignmentCurrent: (key) =>
      state.active && key === 'user:' + user.id,
  },
  'web/lib/service/analytics': {
    track: async (name, p) => {
      events.push({ name, ...p })
      return true
    },
  },
}
const Dialog = load(
  'web/components/onboarding/welcome-dialog.tsx',
  {
    ...shared,
    'next/dynamic': { default: () => () => h('div', null, 'Real bet') },
    'web/lib/welcome-rollout': rollout(config),
    'common/welcome-flow': load('common/src/welcome-flow.ts', {
      lodash: require('lodash'),
      './calculate': {},
      './util/time': { HOUR_MS: 3600000 },
    }),
    'web/components/buttons/button': { Button: 'button' },
    'web/lib/api/api': {
      api: async (name, p) => {
        writes.push([name, p.event])
        return { recorded: true }
      },
    },
    'web/lib/util/signed-out-bet': {
      hasPendingBet: () => false,
      isInSignedOutBetTest: () => false,
      markWelcomeFinished: () => {},
    },
    './welcome-frame': { WelcomeFrame: (p) => (p.open ? p.children : null) },
    './welcome-intro': {
      WelcomeIntro: (p) =>
        h('div', null, step('Next', p.onNext), step('Skip', p.onSkip)),
    },
    './welcome-guide': {
      WelcomeGuide: (p) => step('Practice ' + p.guide, p.onNext),
    },
    './welcome-first-bet': { loadWelcomeMarkets: async () => [] },
  },
  { window, URLSearchParams, console }
).default
const { WelcomeReturnTracker } = load(
  'web/components/onboarding/welcome-return-tracker.tsx',
  {
    ...shared,
    'common/envs/constants': { ENV: 'PROD' },
    'next/router': {
      useRouter: () => ({ asPath: state.path, isReady: true, query: {} }),
    },
    'web/hooks/use-page-visible': { useIsPageVisible: () => state.visible },
  },
  { document, Date: { now: () => state.now } }
)

function account(variant) {
  return {
    id: user.id,
    welcomeGuide: { experiment: common.WELCOME_EXPERIMENT, variant },
  }
}
for (const variant of ['a', 'b', 'skip']) {
  test(
    'production signup follows original assignment despite URL · ' + variant,
    async () => {
      const arm = variant === 'skip' ? 'a' : variant
      window.history.replaceState(
        null,
        '',
        '/?replay=1&guide=' + (arm === 'a' ? 'b' : 'a')
      )
      state.account = account(arm)
      events.length = 0
      writes.length = 0
      const div = document.createElement('div')
      const root = createRoot(div)
      const click = async (label) =>
        act(async () => {
          Array.from(div.querySelectorAll('button'))
            .find((b) => b.textContent === label)
            .click()
        })
      await act(async () =>
        root.render(
          h(Dialog, { user, pathname: '/home', onContractPage: false })
        )
      )
      assert.equal(events[0].variant, arm)
      assert.equal(events[0].experiment, common.WELCOME_EXPERIMENT)
      if (variant === 'skip') await click('Skip')
      else {
        await click('Next')
        await click('Practice ' + arm)
      }
      if (variant === 'a') {
        assert.match(div.textContent, /Real bet/)
        assert.equal(writes.length, 0)
      } else {
        assert.deepEqual(writes, [
          ['record-welcome-tip', 'start'],
          ['me/update', undefined],
        ])
        assert.equal(events.at(-1).variant, arm)
        assert.equal(
          events.at(-1).outcome,
          variant === 'skip' ? 'skip-to-tips' : 'tips'
        )
      }
      await act(async () => root.unmount())
    }
  )
}
test('returns ignore background, account transitions and repeat views', async () => {
  events.length = 0
  const root = createRoot(document.createElement('div'))
  const render = async () =>
    act(async () => root.render(h(WelcomeReturnTracker)))
  state.account = account('b')
  state.now = user.createdTime + day
  state.active = false
  await render()
  state.active = true
  state.visible = false
  await render()
  state.account.id = 'other'
  state.visible = true
  await render()
  assert.equal(events.length, 0)
  state.account = account('b')
  await render()
  state.path = '/market'
  await render()
  state.now = user.createdTime + 7 * day
  state.path = '/browse'
  await render()
  assert.deepEqual(
    events.map((e) => [e.day, e.variant]),
    [
      [1, 'b'],
      [7, 'b'],
    ]
  )
  await act(async () => root.unmount())
})

test('Next no longer promises a shortcut completed in another tab', async () => {
  const noop = () => null
  const WelcomeTips = load(
    'web/components/onboarding/welcome-tips.tsx',
    {
      ...shared,
      '@floating-ui/react': {
        useFloating: () => ({ refs: { setFloating: noop } }),
        FloatingArrow: noop,
        arrow: noop,
        offset: noop,
        flip: noop,
        shift: noop,
      },
      'react-icons/lu': { LuLineChart: noop, LuArrowRight: noop },
      'react-dom': require('react-dom'),
      clsx: { default: () => '' },
      'next/router': { useRouter: () => ({ pathname: '/browse' }) },
      'web/components/contract/answer-format-details': { answerFormats: {} },
      'web/lib/api/api': { api: async () => ({ recorded: true }) },
      './tips-replay': {},
      './market-tip': { chooseMarketExample, marketShortcut },
      './welcome-tips.module.css': { default: { target: 'target' } },
    },
    {
      document,
      window,
      setTimeout,
      clearTimeout,
      MutationObserver: window.MutationObserver,
      requestAnimationFrame: window.requestAnimationFrame,
      cancelAnimationFrame: window.cancelAnimationFrame,
    }
  ).default
  const feed = document.createElement('div')
  document.body.append(feed)
  const { question } = feedRow(feed, 'moon', 0, 120)
  const root = createRoot(document.createElement('div'))
  const render = async (...seen) => {
    state.account = { ...account('b'), welcomeTips: ['start', ...seen] }
    await act(async () => root.render(h(WelcomeTips)))
  }
  try {
    await render()
    await act(async () => new Promise((resolve) => setTimeout(resolve, 350)))
    const label = () =>
      document.querySelector('aside button:last-child')?.textContent.trim()
    assert.equal(label(), 'Next')
    for (const seen of ['bet', 'sides']) {
      await render('market', seen)
      assert.equal(question.hasAttribute('data-welcome-active'), true)
      assert.equal(label(), 'Got it')
    }
  } finally {
    await act(async () => root.unmount())
    feed.remove()
  }
})
