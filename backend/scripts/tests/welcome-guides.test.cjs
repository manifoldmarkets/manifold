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
