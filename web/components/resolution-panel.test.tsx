// Resolving to a percent needs one. From web/:
//   node -r ./test-register.cjs --test components/resolution-panel.test.tsx
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import * as React from 'react'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type Props = Record<string, any>

const PANEL = 'web/components/resolution-panel'
let page: ReturnType<typeof openPage>
let choose: (outcome: string) => void
// The row with the percent and the Resolve button, as last drawn.
let row: React.ReactNode
let ResolutionPanel: typeof import('./resolution-panel').ResolutionPanel

beforeEach(async () => {
  await import('./resolution-panel')
  page = openPage()
  const nothing = () => null
  standIn({
    'web/components/bet/yes-no-selector': {
      YesNoCancelSelector: (props: Props) => {
        choose = props.onSelect
        return null
      },
    },
    'web/components/layout/row': {
      Row: (props: Props) => {
        row = props.children
        return null
      },
    },
    'web/components/layout/col': { Col: nothing },
    'web/components/layout/spacer': { Spacer: nothing },
    'web/hooks/use-user': { useUser: () => null },
  })
  reload(PANEL)
  ResolutionPanel = (await import('./resolution-panel')).ResolutionPanel
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
  reload(PANEL)
})

const elements = (nodes: React.ReactNode): React.ReactElement<Props>[] =>
  React.Children.toArray(nodes).flatMap((node) =>
    React.isValidElement<Props>(node)
      ? [node, ...elements(node.props.children)]
      : []
  )
const having = (name: string) =>
  elements(row).find((e) => name in e.props)?.props ??
  assert.fail(name + ' is not on screen')
const canResolve = () => !having('disabled').disabled
const type = (percent?: number) =>
  settled(() => having('prob').onChange(percent))

const contract: any = {
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  pool: { YES: 100, NO: 100 },
  p: 0.5,
}

for (const inModal of [false, true]) {
  test(`a percent is needed, ${
    inModal ? 'in a window' : 'on the page'
  }`, async () => {
    await mountComponent(() => (
      <ResolutionPanel
        contract={contract}
        inModal={inModal}
        onClose={() => {}}
      />
    ))
    assert.equal(canResolve(), false)

    await settled(() => choose('MKT'))
    assert.equal(canResolve(), true)
    await type(undefined)
    assert.equal(canResolve(), false)
    await type(0)
    assert.equal(canResolve(), true)

    // The others don't use it.
    await type(undefined)
    for (const outcome of ['YES', 'NO', 'CANCEL']) {
      await settled(() => choose(outcome))
      assert.equal(canResolve(), true)
    }
  })
}
