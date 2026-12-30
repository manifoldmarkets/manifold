import { Menu, MenuItem, MenuItems, Transition } from '@headlessui/react'
import { ChevronDownIcon, PencilIcon, XIcon } from '@heroicons/react/solid'
import {
  listenToOrderUpdates,
  recordClosedOrders,
} from 'client-common/hooks/use-bets'
import { useEvent } from 'client-common/hooks/use-event'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import clsx from 'clsx'
import {
  DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
  HOUSE_LIQUIDITY_PROVIDER_ID,
} from 'common/antes'
import { DisplayUser } from 'common/api/user-types'
import { Bet } from 'common/bet'
import { unionCopies } from 'common/live-reads'
import { Contract, CPMMNumericContract, MarketContract } from 'common/contract'
import { groupBy, minBy, sortBy, uniqBy } from 'lodash'
import { Fragment, memo, useEffect, useRef, useState } from 'react'
import { Button } from 'web/components/buttons/button'
import { FeedBet, FeedBetWithGraphAction } from 'web/components/feed/feed-bets'
import { FeedLiquidity } from 'web/components/feed/feed-liquidity'
import { MultiNumericBetGroup } from 'web/components/feed/feed-multi-numeric-bet-group'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import generateFilterDropdownItems from 'web/components/search/search-dropdown-helpers'
import { Avatar } from 'web/components/widgets/avatar'
import DropdownMenu from 'web/components/widgets/dropdown-menu'
import { Input } from 'web/components/widgets/input'
import ShortToggle from 'web/components/widgets/short-toggle'
import { LoadMoreUntilNotVisible } from 'web/components/widgets/visibility-observer'
import { useHideApiTrades } from 'web/hooks/use-hide-api-trades'
import { useLiquidity } from 'web/hooks/use-liquidity'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'

export const BetsTabContent = memo(function BetsTabContent(props: {
  contract: Contract
  bets: Bet[]
  totalBets: number
  totalBetsIsFloor?: boolean
  setReplyToBet?: (bet: Bet) => void
  setGraphUser?: (user: DisplayUser | undefined) => void
  setHideGraph?: (hide: boolean) => void
}) {
  const {
    contract,
    setReplyToBet,
    totalBets,
    totalBetsIsFloor: countIsFloor,
    setGraphUser,
    setHideGraph,
  } = props
  const { outcomeType } = contract
  const [olderBets, setOlderBets] = useState<Bet[]>([])
  const [loadFailed, setLoadFailed] = useState(false)
  const [finishedLoadingMatchingBets, setFinishedLoadingMatchingBets] =
    useState(false)

  const [minAmountFilterIndex, setMinAmountFilterIndex] =
    usePersistentInMemoryState(0, `bet-amount-filter-${contract.id}`)
  const [hideApiTrades, setHideApiTrades] = useHideApiTrades()
  const isNumber = outcomeType === 'NUMBER'

  // User filter state
  const [selectedUser, setSelectedUser] = useState<DisplayUser | undefined>()
  const [userSearchTerm, setUserSearchTerm] = useState('')
  const [isEditingUserFilter, setIsEditingUserFilter] = useState(false)
  const [highlightedIndex, setHighlightedIndex] = useState(-1)
  const [searchedUsers, setSearchedUsers] = useState<DisplayUser[]>([])
  const userSearchInputRef = useRef<HTMLInputElement>(null)
  const searchRequestId = useRef(0)

  useEffect(() => {
    setHighlightedIndex(-1)
    if (!userSearchTerm) {
      setSearchedUsers([])
      return
    }
    const requestId = ++searchRequestId.current
    api('search-contract-positions', {
      contractId: contract.id,
      term: userSearchTerm,
      limit: 5,
    }).then((results) => {
      // Ignore stale responses
      if (requestId === searchRequestId.current) {
        setSearchedUsers(results)
      }
    })
  }, [userSearchTerm, contract.id])
  useEffect(() => {
    if (isEditingUserFilter && userSearchInputRef.current) {
      userSearchInputRef.current.focus()
    }
  }, [isEditingUserFilter])

  const selectUser = (user: DisplayUser) => {
    setSelectedUser(user)
    setUserSearchTerm('')
    setIsEditingUserFilter(false)
    setHighlightedIndex(-1)
    setOlderBets([])
    track('select-bet-user-filter', {
      contractSlug: contract.slug,
      contractName: contract.question,
      userId: user.id,
      userName: user.name,
    })
  }

  // Min amount filter options
  const minAmountOptions = [
    { label: 'Any amount', value: undefined },
    { label: 'M$100+', value: 100 },
    { label: 'M$1,000+', value: 1000 },
    { label: 'M$10,000+', value: 10000 },
  ]
  const selectedMinAmount = minAmountOptions[minAmountFilterIndex].value

  // Drop pages loaded under other filters during render, before loadMore
  // measures where to continue from. Clicks already clear them, but the API
  // trades filter also changes on its own when the user's saved value loads or
  // is changed in another tab.
  const filtersKey = `${selectedMinAmount}-${selectedUser?.id}-${hideApiTrades}`
  const [olderBetsFiltersKey, setOlderBetsFiltersKey] = useState(filtersKey)
  if (olderBetsFiltersKey !== filtersKey) {
    setOlderBetsFiltersKey(filtersKey)
    setOlderBets([])
    setFinishedLoadingMatchingBets(false)
  }

  // Filter initial and live-updated bets on client side; older bets are also
  // filtered by the server when loaded.
  const passesBetFilters = (bet: Bet) => {
    if (selectedMinAmount && Math.abs(bet.amount) < selectedMinAmount)
      return false
    if (selectedUser && bet.userId !== selectedUser.id) return false
    if (hideApiTrades && bet.isApi) return false
    return true
  }
  // A trade can be in both: the page's bets get the user's own trade read
  // again after it (its broadcast missed) when a page loaded holds it. Its
  // copies combine (the most fills, closed if either is), before filtering
  // by amount, which fills change.
  const bets = unionCopies(props.bets, olderBets).filter(passesBetFilters)
  listenToOrderUpdates(contract.id, setOlderBets, true)

  const oldestBet = minBy(bets, (b) => b.createdTime)

  const lps = useLiquidity(contract.id) ?? []
  const visibleLps = lps.filter(
    (l) =>
      !l.isAnte &&
      l.userId !== HOUSE_LIQUIDITY_PROVIDER_ID &&
      l.userId !== DEV_HOUSE_LIQUIDITY_PROVIDER_ID &&
      l.amount > 0 &&
      !minAmountFilterIndex &&
      !selectedUser // Hide liquidity when filtering by user
  )
  const betsByBetGroupId = isNumber
    ? groupBy(bets, (bet) => bet.betGroupId ?? bet.id)
    : {}
  const groupedBets = Object.values(betsByBetGroupId)

  const items = [
    ...(isNumber
      ? groupedBets.map((bets) => ({
          type: 'betGroup' as const,
          id: 'bets-tab-' + bets[0].betGroupId,
          bets,
        }))
      : bets.map((bet) => ({
          type: 'bet' as const,
          id: 'bets-tab-' + bet.id + '-' + 'false',
          bet,
        }))),
    ...visibleLps.map((lp) => ({
      type: 'liquidity' as const,
      id: lp.id,
      lp,
    })),
  ]

  const totalItems = totalBets + visibleLps.length
  const totalLoadedItems = bets.length + visibleLps.length

  const shouldLoadMore =
    (countIsFloor || totalLoadedItems < totalItems) &&
    !finishedLoadingMatchingBets
  const [now] = useState(Date.now())
  const oldestBetTime = oldestBet?.createdTime ?? now

  // Bumped whenever the filters change, so a page requested under earlier
  // filters can be dropped when it arrives.
  const filtersEpochRef = useRef(0)
  const loadPage = async (epoch: number) => {
    try {
      const newBets = await api('bets', {
        contractId: contract.id,
        beforeTime: oldestBetTime,
        limit: 50,
        filterRedemptions: !isNumber,
        includeZeroShareRedemptions: isNumber,
        minAmount: selectedMinAmount,
        userId: selectedUser?.id,
        excludeApi: hideApiTrades,
      })
      // Orders it holds closed are closed for open orders lists too, even if
      // the filters have changed since: a fill is a fill.
      recordClosedOrders(newBets)
      // Stale: appending it could move the next page past trades the current
      // filters show. Report more so the loader carries on.
      if (filtersEpochRef.current !== epoch) return true

      setLoadFailed(false)
      if (newBets.length > 0) {
        setOlderBets((bets) => uniqBy([...bets, ...newBets], (b) => b.id))
        return true
      }
      setFinishedLoadingMatchingBets(true)
      return false
    } catch (err) {
      console.error(err)
      if (filtersEpochRef.current !== epoch) return true
      setLoadFailed(true)
      return false
    }
  }

  // The filter effect and the observer can ask for the same page at once.
  const inFlightRef = useRef<{
    epoch: number
    promise: Promise<boolean>
  } | null>(null)
  const loadMore = useEvent(() => {
    if (!shouldLoadMore) return Promise.resolve(false)
    const epoch = filtersEpochRef.current
    const inFlight = inFlightRef.current
    if (inFlight?.epoch === epoch) return inFlight.promise

    const promise = loadPage(epoch).finally(() => {
      if (inFlightRef.current?.promise === promise) inFlightRef.current = null
    })
    inFlightRef.current = { epoch, promise }
    return promise
  })
  useEffect(() => {
    filtersEpochRef.current++
    setLoadFailed(false)
    setOlderBets([])
    setFinishedLoadingMatchingBets(false)
    loadMore()
  }, [selectedMinAmount, selectedUser?.id, hideApiTrades])

  const allItems = sortBy(items, (item) =>
    item.type === 'bet'
      ? -item.bet.createdTime
      : item.type === 'liquidity'
      ? -item.lp.createdTime
      : item.type === 'betGroup'
      ? -item.bets[0].createdTime
      : undefined
  )

  const scrollRef = useRef<HTMLDivElement>(null)
  const isCashContract = contract.token === 'CASH'

  // Determine how many loading rows to show
  const numLoadingRows = !shouldLoadMore
    ? 0
    : countIsFloor
    ? 10
    : Math.min(10, Math.max(0, totalBets - allItems.length))

  return (
    <>
      <div ref={scrollRef} />

      {/* Filters row */}
      <Row className="bg-canvas-50 mb-3 flex-wrap items-center gap-3 rounded-lg px-3 py-2 sm:gap-4 sm:px-4">
        {/* Minimum bet amount filter */}
        <Row className="items-center gap-1.5">
          <span className="text-ink-500 text-xs font-medium uppercase tracking-wide">
            Amount
          </span>
          <DropdownMenu
            items={generateFilterDropdownItems(
              minAmountOptions.map((option, i) => ({
                label: option.label,
                value: i.toString(),
              })),
              (value: string) => {
                const newIndex = parseInt(value)
                setMinAmountFilterIndex(newIndex)
                setOlderBets([]) // Clear older bets to refetch with new filter
                track('change-bet-amount-filter', {
                  contractSlug: contract.slug,
                  contractName: contract.question,
                  minAmount: minAmountOptions[newIndex].value,
                })
              }
            )}
            buttonContent={
              <Row className="text-ink-900 items-center gap-1 text-sm font-medium">
                <span className="whitespace-nowrap">
                  {minAmountOptions[minAmountFilterIndex].label}
                </span>
                <ChevronDownIcon className="text-ink-400 h-4 w-4" />
              </Row>
            }
            menuWidth={'w-36'}
            selectedItemName={minAmountOptions[minAmountFilterIndex].label}
            closeOnClick
          />
        </Row>

        <div className="bg-ink-300 hidden h-4 w-px sm:block" />

        {/* User filter */}
        <Row className="items-center gap-1.5">
          <span className="text-ink-500 text-xs font-medium uppercase tracking-wide">
            Trader
          </span>
          {selectedUser ? (
            <Row className="bg-primary-100 dark:bg-primary-900/30 border-primary-200 dark:border-primary-700/50 items-center gap-1.5 rounded-full border py-0.5 pl-1 pr-2">
              <Avatar
                username={selectedUser.username}
                avatarUrl={selectedUser.avatarUrl}
                size="2xs"
                noLink
              />
              <span className="text-ink-900 max-w-24 truncate text-sm font-medium sm:max-w-none">
                {selectedUser.name}
              </span>
              <button
                onClick={() => {
                  setSelectedUser(undefined)
                  setOlderBets([])
                  track('clear-bet-user-filter', {
                    contractSlug: contract.slug,
                    contractName: contract.question,
                  })
                }}
                className="text-ink-500 hover:text-ink-700 hover:bg-primary-200 dark:hover:bg-primary-800/50 -mr-1 rounded-full p-0.5 transition-colors"
              >
                <XIcon className="h-3.5 w-3.5" />
              </button>
            </Row>
          ) : isEditingUserFilter ? (
            <div className="relative">
              <Row className="items-center gap-1">
                <Input
                  ref={userSearchInputRef}
                  type="text"
                  placeholder="Search traders..."
                  className="h-7 w-32 text-sm sm:w-40"
                  value={userSearchTerm}
                  onChange={(e) => setUserSearchTerm(e.target.value)}
                  onBlur={() => {
                    // Delay to allow click on menu item
                    setTimeout(() => {
                      if (!userSearchTerm) {
                        setIsEditingUserFilter(false)
                      }
                    }, 200)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setUserSearchTerm('')
                      setIsEditingUserFilter(false)
                      setHighlightedIndex(-1)
                    } else if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      const maxIndex = (searchedUsers?.length ?? 0) - 1
                      setHighlightedIndex((prev) =>
                        prev < maxIndex ? prev + 1 : 0
                      )
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault()
                      const maxIndex = (searchedUsers?.length ?? 0) - 1
                      setHighlightedIndex((prev) =>
                        prev > 0 ? prev - 1 : maxIndex
                      )
                    } else if (e.key === 'Enter') {
                      e.preventDefault()
                      if (
                        highlightedIndex >= 0 &&
                        searchedUsers &&
                        searchedUsers[highlightedIndex]
                      ) {
                        selectUser(searchedUsers[highlightedIndex])
                      }
                    }
                  }}
                />
                <button
                  onClick={() => {
                    setUserSearchTerm('')
                    setIsEditingUserFilter(false)
                  }}
                  className="text-ink-400 hover:text-ink-600 hover:bg-ink-200 rounded-full p-1 transition-colors"
                >
                  <XIcon className="h-4 w-4" />
                </button>
              </Row>
              <Menu as="div" className="relative z-20">
                {userSearchTerm.length > 0 &&
                  searchedUsers &&
                  searchedUsers.length > 0 && (
                    <Transition
                      show={
                        userSearchTerm.length > 0 &&
                        !!searchedUsers &&
                        searchedUsers.length > 0
                      }
                      as={Fragment}
                      enter="transition ease-out duration-100"
                      enterFrom="transform opacity-0 scale-95"
                      enterTo="transform opacity-100 scale-100"
                      leave="transition ease-in duration-75"
                      leaveFrom="transform opacity-100 scale-100"
                      leaveTo="transform opacity-0 scale-95"
                    >
                      <MenuItems
                        static
                        className="divide-ink-100 bg-canvas-0 ring-ink-200 absolute left-0 mt-1 w-52 origin-top-left cursor-pointer divide-y rounded-lg shadow-lg ring-1 focus:outline-none"
                      >
                        <div className="py-1">
                          {searchedUsers.map((user, index) => (
                            <MenuItem key={user.id}>
                              <button
                                className={clsx(
                                  'group flex w-full items-center gap-2.5 px-3 py-2 text-sm transition-colors',
                                  highlightedIndex === index
                                    ? 'bg-primary-100 dark:bg-primary-900/30'
                                    : 'hover:bg-ink-50'
                                )}
                                onClick={() => selectUser(user)}
                                onMouseEnter={() => setHighlightedIndex(index)}
                              >
                                <Avatar
                                  username={user.username}
                                  avatarUrl={user.avatarUrl}
                                  size="xs"
                                  noLink
                                />
                                <span className="text-ink-900 truncate font-medium">
                                  {user.name}
                                </span>
                              </button>
                            </MenuItem>
                          ))}
                        </div>
                      </MenuItems>
                    </Transition>
                  )}
              </Menu>
            </div>
          ) : (
            <button
              onClick={() => setIsEditingUserFilter(true)}
              className="text-ink-900 hover:bg-ink-100 flex items-center gap-1 rounded-md px-2 py-0.5 text-sm font-medium transition-colors"
            >
              <span>All</span>
              <PencilIcon className="text-ink-400 h-3 w-3" />
            </button>
          )}
        </Row>

        <div className="bg-ink-300 hidden h-4 w-px sm:block" />

        {/* API trades filter */}
        <Row className="items-center gap-2">
          <span className="text-ink-500 text-xs font-medium uppercase tracking-wide">
            Hide API trades
          </span>
          <ShortToggle
            on={hideApiTrades}
            setOn={(enabled) => {
              setHideApiTrades(enabled)
              setOlderBets([])
              track('toggle-hide-api-trades-filter', {
                contractSlug: contract.slug,
                contractName: contract.question,
                hideApiTrades: enabled,
              })
            }}
            size="sm"
          />
        </Row>
      </Row>

      <Col className="mb-4 gap-2">
        {allItems.length === 0 && !shouldLoadMore && (
          <div className="text-ink-500 py-8 text-center text-sm">
            No trades found with the selected filters.
          </div>
        )}
        {allItems.map((item) =>
          item.type === 'bet' ? (
            setGraphUser ? (
              <FeedBetWithGraphAction
                onReply={setReplyToBet}
                key={item.id}
                contract={contract as MarketContract}
                bet={item.bet}
                setGraphUser={setGraphUser}
                setHideGraph={setHideGraph}
              />
            ) : (
              <FeedBet
                onReply={setReplyToBet}
                key={item.id}
                contract={contract as MarketContract}
                bet={item.bet}
              />
            )
          ) : item.type === 'betGroup' ? (
            <MultiNumericBetGroup
              key={item.id}
              contract={contract as CPMMNumericContract}
              bets={item.bets}
            />
          ) : (
            <div
              key={item.id}
              className="rounded-lg border border-purple-200 bg-gradient-to-r from-pink-100 via-purple-100 to-indigo-100 px-3 py-2.5 dark:border-purple-800/50 dark:from-pink-900/30 dark:via-purple-900/30 dark:to-indigo-900/30 sm:px-4 sm:py-3"
            >
              <FeedLiquidity
                liquidity={item.lp}
                isCashContract={isCashContract}
              />
            </div>
          )
        )}
        {shouldLoadMore && loadFailed && (
          <Row className="bg-canvas-0 border-ink-200 text-ink-600 w-full items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm sm:px-4 sm:py-3">
            <span role="status">Couldn&apos;t load more trades.</span>
            <Button
              size="xs"
              color="gray-outline"
              className="shrink-0"
              onClick={() => {
                setLoadFailed(false)
                // Retry even if the loading rows push the trigger out of view.
                // If the observer asks too, it shares this request.
                loadMore()
              }}
            >
              Try again
            </Button>
          </Row>
        )}
        {shouldLoadMore &&
          !loadFailed &&
          !minAmountFilterIndex &&
          !selectedUser &&
          !hideApiTrades &&
          Array(numLoadingRows)
            .fill(0)
            .map((_, i) => <LoadingBetRow key={`loading-${i}`} />)}
      </Col>

      {/* Stop automatic paging on failure. A retry or a filter change mounts
          a new observer so it checks visibility even without a scroll. */}
      {!loadFailed && (
        <LoadMoreUntilNotVisible key={filtersKey} loadMore={loadMore} />
      )}
    </>
  )
})

function LoadingBetRow() {
  return (
    <div className="bg-canvas-0 border-ink-200 flex w-full animate-pulse gap-3 rounded-lg border px-3 py-2.5 sm:px-4 sm:py-3">
      {/* Avatar skeleton */}
      <div className="bg-ink-200 h-8 w-8 shrink-0 rounded-full" />
      <Col className="flex-1 justify-center gap-2">
        <div className="bg-ink-200 h-4 w-3/4 rounded" />
        <div className="bg-ink-100 h-3 w-1/2 rounded" />
      </Col>
    </div>
  )
}
