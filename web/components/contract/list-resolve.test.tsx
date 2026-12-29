// The Resolve button on the creator's own closed markets in a list. From web/:
//   node -r ./test-register.cjs --test components/contract/list-resolve.test.tsx
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import type { ReactNode } from 'react'
import type { Contract } from 'common/contract'
import {
  mountComponent,
  openPage,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type Handler = (event: object) => void

let press: Handler | undefined
let panel: string | undefined
let ResolveButton: typeof import('./contract-table-action').ResolveButton

const showsPanel = (name: string) => () => {
  panel = name
  return null
}

before(async () => {
  standIn({
    'web/hooks/use-user': { useUser: () => ({ id: 'me' }) },
    'web/components/buttons/button': {
      Button: (props: { onClick: Handler }) => {
        press = props.onClick
        return null
      },
    },
    'web/components/layout/modal': {
      Modal: (props: { children: ReactNode }) => props.children,
    },
    'web/components/resolution-panel': {
      ResolutionPanel: showsPanel('yes/no'),
    },
    'web/components/numeric-resolution-panel': {
      NumericResolutionPanel: showsPanel('value'),
    },
    'web/components/answers/answer-resolve-panel': {
      AnswersResolvePanel: showsPanel('one answer'),
      IndependentAnswersResolvePanel: showsPanel('each answer'),
    },
    // Not opened here, and they bring half the site with them.
    'web/components/bet/bet-dialog': {},
    'web/components/poll/poll-panel': {},
    'web/components/contract/contracts-table': {},
    'web/lib/firebase/users': {},
    'web/lib/service/analytics': {},
    'web/lib/util/signed-out-bet': {},
  })
  ResolveButton = (await import('./contract-table-action')).ResolveButton
})
after(restoreModules)

const resolveFromList = async (market: object) => {
  press = panel = undefined
  const page = openPage()
  const contract = { creatorId: 'me', closeTime: 1, ...market } as Contract
  await mountComponent(() => <ResolveButton contract={contract} />)
  if (press)
    await settled(() =>
      press?.({ preventDefault: () => {}, stopPropagation: () => {} })
    )
  await unmountAll()
  page.close()
  return press && panel
}

for (const outcomeType of ['MULTIPLE_CHOICE', 'MULTI_NUMERIC', 'DATE'])
  for (const mechanism of ['cpmm-multi-1', 'cpmm-multi-2'])
    test(`${outcomeType}, ${mechanism}`, async () => {
      const market = { outcomeType, mechanism }
      assert.equal(
        await resolveFromList({ ...market, shouldAnswersSumToOne: true }),
        'one answer'
      )
      assert.equal(
        await resolveFromList({ ...market, shouldAnswersSumToOne: false }),
        'each answer'
      )
    })

test('the other kinds are as they were', async () => {
  const cpmm = { mechanism: 'cpmm-1' }
  const none = { mechanism: 'none' }
  assert.equal(
    await resolveFromList({ ...cpmm, outcomeType: 'BINARY' }),
    'yes/no'
  )
  assert.equal(
    await resolveFromList({ ...cpmm, outcomeType: 'PSEUDO_NUMERIC' }),
    'value'
  )
  for (const market of [
    { ...none, outcomeType: 'POLL' },
    { ...none, outcomeType: 'BOUNTIED_QUESTION' },
    { mechanism: 'perp', outcomeType: 'PERP' },
  ])
    assert.equal(await resolveFromList(market), undefined)
})

test('not on open or resolved markets, or somebody else’s', async () => {
  const dates = { outcomeType: 'DATE', mechanism: 'cpmm-multi-1' }
  for (const other of [
    { closeTime: Date.now() + 1e6 },
    { isResolved: true },
    { creatorId: 'you' },
  ])
    assert.equal(await resolveFromList({ ...dates, ...other }), undefined)
})
