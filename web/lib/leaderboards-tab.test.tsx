// The leaderboard you had open is there again after Back. From web/:
//   node -r ./test-register.cjs --test lib/leaderboards-tab.test.tsx
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import * as React from 'react'
import {
  mountComponent,
  openPage,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type Props = Record<string, any>

let page: ReturnType<typeof openPage>
let Leaderboards: React.FunctionComponent
// The address, as the browser keeps it, and the page as last drawn.
let address: string
let drawn: React.ReactNode
let asked: string

beforeEach(async () => {
  address = '/leaderboards'
  let redraw = () => {}
  const useAddress = () => {
    const [, setCount] = React.useState(0)
    redraw = () => setCount((count) => count + 1)
    return new URLSearchParams(address.split('?')[1])
  }
  const replace = async (url: string) => {
    address = url
    redraw()
  }
  standIn({
    'next/router': {
      useRouter: () => ({
        isReady: true,
        pathname: '/leaderboards',
        query: Object.fromEntries(useAddress()),
        replace,
      }),
    },
    'next/navigation': { useSearchParams: useAddress },
    'web/hooks/use-user': { useUser: () => null },
    'web/hooks/use-topic-from-router': { useTopicFromRouter: () => undefined },
    'web/hooks/use-api-getter': {
      useAPIGetter: (_path: string, props: Props) => {
        asked = props.kind
        return { data: [], loading: false }
      },
    },
    // Keeps the page instead of drawing it.
    'web/components/layout/page': {
      Page: (props: Props) => {
        drawn = props.children
        return null
      },
    },
  })
  Leaderboards = (await import('web/pages/leaderboards')).default
  page = openPage()
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
})

const open = async () => {
  await mountComponent(Leaderboards)
  // The page brings the address up to date a moment later.
  await settled(() => new Promise((done) => setTimeout(done, 250)))
}
// Presses the button with this name.
const press = (name: string) => {
  const search = (node: React.ReactNode): Props | undefined => {
    for (const child of React.Children.toArray(node)) {
      const props = (child as React.ReactElement<Props>).props
      const found =
        props && (props.children === name ? props : search(props.children))
      if (found) return found
    }
  }
  return settled(() => search(drawn)!.onClick())
}

test('Back returns to the leaderboard you had open', async () => {
  await open()
  assert.equal(asked, 'profit')
  await press('Volume')
  assert.equal(asked, 'volume')

  // To someone's profile, and Back: the page starts anew at the same address.
  await unmountAll()
  await open()
  assert.equal(asked, 'volume')

  await press('Profit')
  await unmountAll()
  await open()
  assert.equal(asked, 'profit')
})

test('an unknown name in the address is the first leaderboard', async () => {
  address = '/leaderboards?tab=toString'
  await open()
  assert.equal(asked, 'profit')
})
