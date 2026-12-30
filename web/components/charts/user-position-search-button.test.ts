// When the chart's user search asks the server for users. From web/:
//   node -r ./test-register.cjs --test components/charts/user-position-search-button.test.ts
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, test } from 'node:test'
import { createElement, type ReactNode } from 'react'
import {
  mountComponent,
  openPage,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type Props = Record<string, any>
const nothing = () => null
const inside = (props: { children?: ReactNode }) => props.children

let requests: { contractId: string; term: string; answer: () => void }[] = []
let button: Props
let input: Props
let listShown: boolean

// No DOM here, so what would draw an element draws nothing, or its children.
standIn({
  'web/lib/api/api': {
    api: (_path: string, props: { contractId: string; term: string }) =>
      new Promise((resolve) => {
        requests.push({ ...props, answer: () => resolve([{ id: 'someone' }]) })
      }),
  },
  'web/lib/service/analytics': { track: nothing },
  'web/hooks/use-saved-contract-metrics': { useSavedContractMetrics: nothing },
  'web/components/layout/row': { Row: inside },
  'web/components/layout/col': { Col: inside },
  'web/components/buttons/button': {
    IconButton: (props: Props) => ((button = props), null),
  },
  'web/components/widgets/input': {
    Input: (props: Props) => ((input = props), null),
  },
  'web/components/widgets/avatar': { Avatar: nothing },
  'web/components/widgets/tooltip': { Tooltip: nothing },
  'web/components/widgets/dropdown-menu': { default: nothing },
  '@headlessui/react': {
    Menu: inside,
    MenuItem: nothing,
    Transition: inside,
    MenuItems: () => ((listShown = true), null),
  },
})

const openMarket = async (id: string) => {
  const { UserPositionSearchButton } = await import(
    './user-position-search-button'
  )
  const props: Props = { contract: { id }, setDisplayUser: nothing }
  await mountComponent(() => {
    listShown = false
    return createElement(UserPositionSearchButton as any, props)
  })
}
const clickButton = () => settled(() => button.onClick())
const type = (value: string) =>
  settled(() => input.onChange({ target: { value } }))
const terms = () => requests.map((request) => request.term)

let page: ReturnType<typeof openPage>
beforeEach(() => {
  page = openPage()
  requests = []
})
afterEach(async () => {
  await unmountAll()
  page.close()
})
after(restoreModules)

test('users are asked for once the search is open, once a letter', async () => {
  await openMarket('first')
  assert.deepEqual(terms(), [])

  await clickButton()
  assert.deepEqual(terms(), [''])
  await settled(() => requests[0].answer())
  assert.equal(listShown, true)

  await type('a')
  await type('al')
  assert.deepEqual(terms(), ['', 'a', 'al'])
  await clickButton()
  assert.deepEqual(terms(), ['', 'a', 'al'])
})

test("another market's users are not shown while this one's load", async () => {
  await openMarket('second')
  await clickButton()
  assert.equal(requests[0].contractId, 'second')
  assert.equal(listShown, false)
  await settled(() => requests[0].answer())
  assert.equal(listShown, true)
})
