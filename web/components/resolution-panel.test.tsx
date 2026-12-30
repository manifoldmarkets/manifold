// Resolving to a percent, or to the market's own price when the box is empty.
// From web/:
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
let sent: Props[]
let ResolutionPanel: typeof import('./resolution-panel').ResolutionPanel

beforeEach(async () => {
  await import('./resolution-panel')
  page = openPage()
  const nothing = () => null
  sent = []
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
    'web/lib/api/api': {
      APIError: class extends Error {},
      api: async (_path: string, props: Props) => void sent.push(props),
    },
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
const PRICE = 'current market price (43.0%)'

const contract: any = {
  id: 'market',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  pool: { YES: 57, NO: 43 },
  p: 0.5,
}

const buttonIn = (inModal: boolean) => {
  const button = elements(row).find((e) =>
    inModal ? 'loading' in e.props : 'onResolve' in e.props
  )
  const props = button?.props ?? assert.fail('no Resolve button')
  return {
    disabled: !!props.disabled,
    label: inModal
      ? React.Children.toArray(props.children).join('')
      : `Resolve to ${props.label}`,
    press: () => settled(inModal ? props.onClick : props.onResolve),
  }
}
const type = (percent?: number) =>
  settled(() =>
    (
      elements(row).find((e) => 'setProb' in e.props) ??
      assert.fail('no percent box')
    ).props.setProb(percent)
  )

for (const inModal of [false, true]) {
  test(`an empty box is the market price, ${
    inModal ? 'in a window' : 'on the page'
  }`, async () => {
    await mountComponent(() => (
      <ResolutionPanel
        contract={contract}
        inModal={inModal}
        onClose={() => {}}
      />
    ))
    assert.equal(buttonIn(inModal).disabled, true)

    await settled(() => choose('MKT'))
    assert.equal(buttonIn(inModal).label, 'Resolve to 43%')

    await type(undefined)
    assert.equal(buttonIn(inModal).disabled, false)
    assert.equal(buttonIn(inModal).label, `Resolve to ${PRICE}`)
    await buttonIn(inModal).press()
    assert.equal(sent.at(-1)?.outcome, 'MKT')
    assert.equal(sent.at(-1)?.probabilityInt, undefined)

    // 0 is a percent, not an empty box.
    await type(0)
    assert.equal(buttonIn(inModal).label, 'Resolve to 0%')
    await buttonIn(inModal).press()
    assert.equal(sent.at(-1)?.probabilityInt, 0)
  })
}
