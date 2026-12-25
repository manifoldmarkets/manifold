// Where a list of questions says that it couldn't load. From web/:
//   node -r ./test-register.cjs --test components/search/load-more-error.test.tsx
import * as supabaseContracts from 'common/supabase/contracts'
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

const LISTS = [
  'client-common/hooks/use-persistent-in-memory-state',
  'web/hooks/use-persistent-local-state',
  'web/hooks/use-ab-test',
  'web/components/search',
  'web/components/profile/user-contracts-list',
]
let page: ReturnType<typeof openPage>
// The list as last drawn, and what answers its requests.
let drawn: React.ReactNode
let answer: (params: Props) => Promise<Props[]>

let asked = 0
const pageOfQuestions = async ({ limit }: Props) => {
  asked++
  return Array.from({ length: limit }, (_, i) => ({ id: `${asked}-${i}` }))
}
const fail = async () => {
  throw new Error('Internal')
}

beforeEach(async () => {
  // Loads what the lists import before there is a page: some of it would ask
  // more of the page than this one has.
  await import('../profile/user-contracts-list')
  page = openPage()
  answer = pageOfQuestions
  standIn({
    // Runs the real list, but keeps what it draws instead of drawing it.
    'web/components/layout/col': {
      Col: (props: Props) => {
        drawn = props.children
        return null
      },
    },
    'web/hooks/use-user': {
      useUser: () => null,
      useIsAuthorized: () => false,
    },
    'web/hooks/use-is-mobile': { useIsMobile: () => false },
    'web/hooks/use-page-visible': { useIsPageVisible: () => true },
    'web/hooks/use-api-getter': { useAPIGetter: () => ({}) },
    'web/components/sweepstakes-provider': {
      useSweepstakes: () => ({ prefersPlay: true }),
    },
    'web/lib/service/analytics': { track: () => {} },
    'web/lib/api/api': {
      api: (path: string, params: Props) =>
        path === 'search-markets-full' ? answer(params) : Promise.resolve([]),
      searchGroups: async () => ({ lite: [] }),
    },
    'web/lib/supabase/users': {
      searchUsers: async () => [],
      getFollowedGroupsCount: async () => 0,
      getTotalPublicContractsCreated: async () => 0,
      getCreatorRank: async () => 0,
      getTradersAWeekAgo: async () => 0,
    },
    'common/supabase/contracts': {
      ...supabaseContracts,
      getUnresolvedContractsCount: async () => 0,
    },
  })
  reload(...LISTS)
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
  reload(...LISTS)
})

const elements = (nodes: React.ReactNode): React.ReactElement<Props>[] =>
  React.Children.toArray(nodes).flatMap((node) =>
    React.isValidElement<Props>(node)
      ? [node, ...elements(node.props.children)]
      : []
  )
// The parts of the list that matter here, from top to bottom.
const parts = () =>
  elements(drawn)
    .map((e) => (typeof e.type === 'function' ? e.type.name : ''))
    .filter((name) => ['SearchErrorNotice', 'CombinedResults'].includes(name))
const part = (name: string) => {
  const found = elements(drawn).find(
    (e) => typeof e.type === 'function' && e.type.name === name
  )
  assert.ok(found, `no ${name}`)
  return found.props
}
const loadMore = () =>
  settled(() => void part('LoadMoreUntilNotVisible').loadMore())
const wait = (ms: number) =>
  settled(() => new Promise<void>((done) => setTimeout(done, ms)) as any)

const lists: [string, () => Promise<() => React.ReactNode>][] = [
  [
    'topic page',
    async () => {
      const { Search } = await import('../search')
      return () => <Search persistPrefix="topic" isWholePage />
    },
  ],
  [
    'profile',
    async () => {
      const { UserContractsList } = await import(
        '../profile/user-contracts-list'
      )
      const creator: any = { id: 'me', name: 'Me', creatorTraders: {} }
      return () => <UserContractsList creator={creator} />
    },
  ],
]

for (const [name, load] of lists) {
  test(`${name}: a next page that fails is reported below the results`, async () => {
    const List = await load()
    await mountComponent(() => <>{List()}</>)
    await wait(300)
    assert.deepEqual(parts(), ['CombinedResults'])
    const { length } = part('CombinedResults').contracts

    answer = fail
    await loadMore()
    assert.deepEqual(parts(), ['CombinedResults', 'SearchErrorNotice'])

    answer = pageOfQuestions
    await settled(() => void part('SearchErrorNotice').onRetry())
    assert.deepEqual(parts(), ['CombinedResults'])
    assert.equal(part('CombinedResults').contracts.length, 2 * length)
  })

  test(`${name}: a first page that fails is reported at the top`, async () => {
    answer = fail
    const List = await load()
    await mountComponent(() => <>{List()}</>)
    await wait(300)
    assert.deepEqual(parts(), ['SearchErrorNotice'])
  })
}
