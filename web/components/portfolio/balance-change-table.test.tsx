// The balance log is read again each time it is opened. From web/:
//   node -r ./test-register.cjs --test components/portfolio/balance-change-table.test.tsx
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import * as React from 'react'
import type { User } from 'common/user'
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
type Change = { key: string; amount: number }

// What the server knows, newest change first.
let log: Change[]
let balance: number
// The log requests under way, each with the answer it had when it was sent.
let reads: { limit: number; offset: number; answer: () => Promise<void> }[]
let page: ReturnType<typeof openPage>
let Log: React.FunctionComponent<{ user: User }>
let shown: React.ReactElement<Props>[]

const trade = (key: string, amount: number) => {
  log = [{ key, amount }, ...log]
  balance += amount
}

beforeEach(async () => {
  log = []
  balance = 1000
  trade('first', -100)
  trade('second', -200)
  reads = []
  const api = (path: string, props: { limit: number; offset?: number }) => {
    if (path !== 'get-balance-changes') return Promise.resolve([])
    const { limit, offset = 0 } = props
    const rows = log
      .slice(offset, offset + limit)
      .map((change) => ({ ...change, type: 'LOAN', token: 'M$' }))
    return new Promise((resolve) => {
      const answer = () => settled(() => resolve(rows))
      reads.push({ limit, offset, answer })
    })
  }
  standIn({
    // Runs the real log, but keeps what it returns instead of drawing it.
    'web/components/layout/col': {
      Col: (props: Props) => {
        shown = React.Children.toArray(props.children) as typeof shown
        return null
      },
    },
    'web/lib/api/api': { api },
  })
  reload(
    'client-common/hooks/use-persistent-in-memory-state',
    'client-common/hooks/use-api-getter',
    'web/hooks/use-api-getter',
    'web/components/portfolio/balance-change-table'
  )
  Log = (await import('./balance-change-table')).BalanceChangeTable
  page = openPage()
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
})

const openLog = async () => {
  await unmountAll()
  return mountComponent(() => <Log user={{ id: 'me', balance } as User} />)
}

// The rows on screen, each with the balance beside it.
const rows = () => {
  const list = shown.find((child) => child.props.balanceChanges)!
  const drawn = (list.type as (props: Props) => React.ReactElement<Props>)(
    list.props
  )
  return (
    React.Children.toArray(drawn.props.children) as React.ReactElement<Props>[]
  ).map(({ props }) => `${props.change.key} ${props.balance.mana}`)
}
const nextPage = () =>
  settled(() => shown.find((child) => child.props.getNext)!.props.getNext())
const answerAll = async () => {
  for (const read of reads.splice(0)) await read.answer()
}

test('trade elsewhere and come back: the trade is listed', async () => {
  await openLog()
  assert.equal(reads.length, 1)
  await answerAll()
  assert.deepEqual(rows(), ['second 700', 'first 900'])

  await unmountAll()
  trade('third', -500)
  await openLog()
  // The rows from before stay until the new ones are in.
  assert.equal(rows().length, 2)
  assert.equal(reads.length, 1)
  await answerAll()
  assert.deepEqual(rows(), ['third 200', 'second 700', 'first 900'])
  assert.equal(reads.length, 0)
})

test('an answer from before you left does not replace the new one', async () => {
  await openLog()
  const [old] = reads.splice(0)
  await unmountAll()
  trade('third', -500)
  await openLog()
  await answerAll()
  await old.answer()
  assert.deepEqual(rows(), ['third 200', 'second 700', 'first 900'])
})

test('later pages are read again too', async () => {
  for (let i = 0; i < 100; i++) trade(`old ${i}`, -1)
  await openLog()
  await answerAll()
  await nextPage()
  await answerAll()
  assert.equal(rows()[0], 'old 49 650')

  trade('new', -500)
  await openLog()
  await answerAll()
  await nextPage()
  await answerAll()
  assert.equal(rows()[0], 'old 50 649')
})

test('nothing is read while the log stays open', async () => {
  const { rerender } = await openLog()
  await answerAll()
  trade('fill', -10)
  await rerender()
  assert.equal(reads.length, 0)
})
