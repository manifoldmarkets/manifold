import { ChevronDownIcon, ChevronUpIcon } from '@heroicons/react/solid'
import { useContractBets } from 'client-common/hooks/use-bets'
import { useSubscribeNewComments } from 'client-common/hooks/use-comments'
import { useEvent } from 'client-common/hooks/use-event'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import clsx from 'clsx'
import { Answer } from 'common/answer'
import { Bet } from 'common/bet'
import { ContractComment, getModCommentThreadIds } from 'common/comment'
import { Contract } from 'common/contract'
import { TRADE_TERM } from 'common/envs/constants'
import { buildArray } from 'common/util/array'
import { MINUTE_MS } from 'common/util/time'
import {
  groupBy,
  keyBy,
  mapValues,
  partition,
  sortBy,
  sumBy,
  uniq,
  uniqBy,
} from 'lodash'
import { memo, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { Button } from 'web/components/buttons/button'
import { ParentFeedComment } from 'web/components/comments/comment'
import { ContractCommentInput } from 'web/components/comments/comment-input'
import { CommentEditedContext } from 'web/components/comments/edit-comment-modal'
import { FeedCommentThread } from 'web/components/comments/comment-thread'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import generateFilterDropdownItems from 'web/components/search/search-dropdown-helpers'
import DropdownMenu from 'web/components/widgets/dropdown-menu'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { Tooltip } from 'web/components/widgets/tooltip'
import { VisibilityObserver } from 'web/components/widgets/visibility-observer'
import { useCommentThreads, useModCommentThreads } from 'web/hooks/use-comments'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'

export const CommentsTabContent = memo(function CommentsTabContent(props: {
  staticContract: Contract // contains the comments
  liveContract: Contract // you trade on this
  comments: ContractComment[]
  blockedUserIds: string[]
  setTotalComments?: (length: number) => void
  totalComments: number
  replyTo?: Answer | Bet
  clearReply?: () => void
  className?: string
  highlightCommentId?: string
  pinnedComments: ContractComment[]
  scrollToEnd?: boolean
}) {
  const {
    staticContract,
    liveContract,
    comments: staticComments,
    blockedUserIds,
    setTotalComments,
    totalComments,
    replyTo,
    clearReply,
    className,
    highlightCommentId,
    pinnedComments: staticPinnedComments,
    scrollToEnd,
  } = props
  const user = useUser()

  const { threads, loadMore, loading, page } = useCommentThreads(
    staticContract.id,
    10,
    !!highlightCommentId
  )
  const [highlightedThreads, setHighlightedThreads] = useState<
    { parent: ContractComment; replies: ContractComment[] }[]
  >([])
  const [isLoadingHighlighted, setIsLoadingHighlighted] = useState(false)

  const bets = useContractBets(
    staticContract.id,
    {
      commentRepliesOnly: true,
    },
    useIsPageVisible,
    (params) => api('bets', params)
  )

  const newComments = useSubscribeNewComments(staticContract.id)

  const isBinary = staticContract.outcomeType === 'BINARY'
  const isBountiedQuestion = staticContract.outcomeType == 'BOUNTIED_QUESTION'
  const bestFirst =
    isBountiedQuestion &&
    (!user || user.id !== staticContract.creatorId) &&
    !staticContract.isAutoBounty

  const sorts = buildArray(
    bestFirst ? 'Best' : 'Newest',
    bestFirst ? 'Newest' : 'Best',
    'Mod comments',
    isBinary && `Yes bets`,
    isBinary && 'No bets'
  )

  const [sortIndex, setSortIndex] = usePersistentInMemoryState(
    0,
    `comments-sort-${staticContract.id}`
  )
  const sort = sorts[sortIndex]

  // Comments load a page at a time, newest first, so a mod comment further
  // back isn't on the page yet. Sorting by mod comments reads those threads.
  const modThreads = useModCommentThreads(
    staticContract.id,
    sort === 'Mod comments'
  )

  // Only while that sort is picked: under the others they would sit outside
  // the pages loaded so far.
  const modComments = useMemo(
    () =>
      sort === 'Mod comments'
        ? (modThreads ?? []).flatMap((t) => [t.parent, ...t.replies])
        : [],
    [modThreads, sort]
  )

  const allComments = useMemo(() => {
    const dynamicComments = threads.flatMap((t) => [t.parent, ...t.replies])
    const highlightedComments = highlightedThreads.flatMap((t) => [
      t.parent,
      ...t.replies,
    ])
    const dynamicIds = new Set(dynamicComments.map((c) => c.id))
    const dynamicParentIds = new Set(threads.map((t) => t.parent.id))

    // The API returns parents ordered by created_time DESC with pagination.
    // Any non-deleted parent newer than the oldest loaded parent would have
    // been returned. If it wasn't, it was deleted (stale SSR data).
    // Similarly, the API loads ALL non-deleted replies for each loaded parent.
    // Exclude pinned comments so they don't skew the time window.
    const unpinnedThreads = threads.filter((t) => !t.parent.pinned)
    const oldestDynamicParentTime =
      unpinnedThreads.length > 0
        ? Math.min(...unpinnedThreads.map((t) => t.parent.createdTime))
        : page > 0
        ? -Infinity // API loaded but returned nothing — all comments deleted
        : Infinity // API hasn't loaded yet — preserve static comments

    const freshStaticComments = staticComments.filter((c) => {
      if (dynamicIds.has(c.id)) return false
      if (!c.replyToCommentId && c.createdTime >= oldestDynamicParentTime)
        return false
      if (c.replyToCommentId && dynamicParentIds.has(c.replyToCommentId))
        return false
      return true
    })

    // A comment already on the page keeps the copy it has: each comment
    // holds its own changes on top of that copy, and a swap would undo them
    // on screen. So the mod threads only add what isn't here yet.
    return uniqBy(
      [
        ...(newComments ?? []),
        ...dynamicComments,
        ...highlightedComments,
        ...freshStaticComments,
        ...modComments,
      ],
      'id'
    )
  }, [
    newComments,
    staticComments,
    threads,
    highlightedThreads,
    modComments,
    page,
  ])

  const commentExistsLocally = useMemo(
    () => allComments.some((c) => c.id === highlightCommentId),
    [allComments, highlightCommentId]
  )

  const isLoadingHighlightedComment =
    !!highlightCommentId &&
    !commentExistsLocally &&
    (loading || isLoadingHighlighted)

  useEffect(() => {
    if (highlightCommentId && !commentExistsLocally && !loading) {
      setIsLoadingHighlighted(true)
      api('comment-thread', {
        contractId: staticContract.id,
        commentId: highlightCommentId,
      }).then((res) => {
        const {
          parentComment,
          replyComments,
          parentComments,
          nextParentComments,
          nextReplyComments,
        } = res
        if (parentComment) {
          const newThreads = [
            { parent: parentComment, replies: replyComments },
            ...parentComments.map((p) => ({ parent: p, replies: [] })),
          ]
          if (nextParentComments) {
            const repliesByParent = groupBy(
              nextReplyComments,
              'replyToCommentId'
            )
            nextParentComments.forEach((p) => {
              newThreads.push({
                parent: p,
                replies: repliesByParent[p.id] ?? [],
              })
            })
          }
          setHighlightedThreads(newThreads)
        }
        setIsLoadingHighlighted(false)
      })
    }
  }, [highlightCommentId, commentExistsLocally, loading])

  const sortTooltip =
    sort === 'Best'
      ? isBountiedQuestion
        ? 'Highest bounty, then most likes'
        : 'Most likes first'
      : sort === 'Mod comments'
      ? 'Mod comments first, then newest'
      : null

  // replied to answers/comments are NOT newest, otherwise newest first
  const isReply = (c: ContractComment) => c.replyToCommentId !== undefined

  // Labels turned on or off from this page since it loaded, by comment id.
  // The comments here keep the copies they were loaded with, so the mod sort
  // reads those changes from this.
  const [modLabelEdits, setModLabelEdits] = useState<{
    [commentId: string]: boolean
  }>({})

  // The mod sort goes by the labels the page shows.
  const modThreadIds = useMemo(
    () => getModCommentThreadIds(allComments, modLabelEdits),
    [allComments, modLabelEdits]
  )

  // Threads with a mod comment go first under the mod sort. Both groups then
  // run newest first, so with no mod comments this is the Newest order.
  const isInModThread = (c: ContractComment) =>
    modThreadIds.has(c.id) && !c.hidden

  const isOwnRecent = (c: ContractComment) =>
    c.createdTime > Date.now() - 10 * MINUTE_MS && c.userId === user?.id

  const strictlySortedComments = sortBy(allComments, [
    sort === 'Mod comments'
      ? (c) => (isReply(c) ? c.createdTime : isInModThread(c) ? 0 : 1)
      : sort === 'Best'
      ? (c) =>
          isReply(c)
            ? c.createdTime
            : // For your own recent comments, show first.
            isOwnRecent(c)
            ? -Infinity
            : c.hidden
            ? Infinity
            : -(
                (c.bountyAwarded ?? 0) * 1000 +
                (c.likes ?? 0) -
                (c.dislikes ?? 0)
              )
      : sort === 'Yes bets'
      ? (c: ContractComment) => -(c.betReplyAmountsByOutcome?.['YES'] ?? 0)
      : sort === 'No bets'
      ? (c: ContractComment) => -(c.betReplyAmountsByOutcome?.['NO'] ?? 0)
      : // Newest
        (c) => c,
    (c) => (isReply(c) ? c.createdTime : c.hidden ? Infinity : -c.createdTime),
  ])

  const commentsByParent = groupBy(
    strictlySortedComments,
    (c) => c.replyToCommentId ?? '_'
  )

  const commentById = keyBy(allComments, 'id')

  // lump comments on load/sort to prevent jumping
  const [frozenCommentIds, refreezeIds] = useReducer(
    () => strictlySortedComments.map((c) => c.id),
    strictlySortedComments.map((c) => c.id)
  )
  useEffect(() => {
    if (user) refreezeIds()
  }, [user?.id])
  // The mod threads arrive after the sort is picked: put them in their places.
  useEffect(() => {
    if (modThreads) refreezeIds()
  }, [modThreads])
  // A label turned on or off from a comment's edit box. Under the mod sort
  // the thread moves to its new place at once.
  const onCommentEdited = useEvent(
    (commentId: string, edit: Pick<ContractComment, 'isModComment'>) => {
      const isModComment = !!edit.isModComment
      const wasModComment =
        modLabelEdits[commentId] ?? !!commentById[commentId]?.isModComment
      if (isModComment === wasModComment) return
      setModLabelEdits((edits) => ({ ...edits, [commentId]: isModComment }))
      if (sort === 'Mod comments') refreezeIds()
    }
  )

  // Lump the original comments in a contiguous chunk so they don't jump
  // around. A later comment goes above the chunk if it sorts above all of
  // it, and under it otherwise.
  const lumpFrozen = (sorted: ContractComment[]) => {
    const isFrozen = (c: ContractComment) => frozenCommentIds.includes(c.id)
    const firstOldCommentIndex = sorted.findIndex(isFrozen)
    if (firstOldCommentIndex < 0) return sorted
    const ids = new Set(sorted.map((c) => c.id))
    return [
      ...sorted.slice(0, firstOldCommentIndex),
      ...frozenCommentIds
        .filter((id) => ids.has(id))
        .map((id) => commentById[id]),
      ...sorted.slice(firstOldCommentIndex).filter((c) => !isFrozen(c)),
    ]
  }

  // The mod sort lumps its two groups apart. A comment that arrives while
  // the page is open then lands where the newest sit, under the mod threads,
  // and not under everything.
  const sortedComments =
    sort === 'Mod comments'
      ? partition(
          strictlySortedComments,
          (c) => !isReply(c) && isInModThread(c)
        ).flatMap(lumpFrozen)
      : lumpFrozen(strictlySortedComments)

  const parentComments = sortedComments.filter(
    (c) => c.replyToCommentId === undefined
  )

  const childrensBounties = isBountiedQuestion
    ? mapValues(commentsByParent, (comments) =>
        sumBy(comments, (c) => c?.bountyAwarded ?? 0)
      )
    : {}

  useEffect(() => {
    if (allComments.length > totalComments) {
      setTotalComments?.(allComments.length)
    }
  }, [allComments.length, totalComments])

  const pinnedComments = uniqBy(
    staticPinnedComments.concat(
      allComments.filter((comment) => comment.pinned)
    ),
    'id'
  )

  // Get unique commenter user IDs for mention prioritization (excluding creator, who's always first)
  const commenterUserIds = useMemo(
    () =>
      uniq(allComments.map((c) => c.userId)).filter(
        (id) => id !== staticContract.creatorId
      ),
    [allComments, staticContract.creatorId]
  )

  const onVisibilityUpdated = useEvent((visible: boolean) => {
    if (visible && !loading) loadMore()
  })

  const endOfMessagesRef = useRef<any>(null)

  useEffect(() => {
    if (endOfMessagesRef && scrollToEnd)
      endOfMessagesRef.current?.scrollIntoView({
        behavior: 'auto',
        block: 'start',
      })
  }, [endOfMessagesRef])

  const [expandGptSummary, setExpandGptSummary] = usePersistentInMemoryState(
    false,
    `expand-gpt-summary-${staticContract.id}`
  )

  function getSortLabel(sort: string) {
    if (sort == 'Yes bets') return `Yes ${TRADE_TERM}s`
    if (sort == 'No bets') return `No ${TRADE_TERM}s`
    return sort
  }

  return (
    <Col className={clsx(className, scrollToEnd && 'flex-col-reverse')}>
      <div ref={endOfMessagesRef} />
      <ContractCommentInput
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={false}
        replyTo={replyTo}
        className="mb-4 mr-px mt-px"
        playContract={staticContract}
        clearReply={clearReply}
        trackingLocation={'contract page'}
        commentTypes={['comment', 'repost']}
        commenterUserIds={commenterUserIds}
      />

      {staticContract.gptCommentSummary && (
        <Button
          className="mb-2 rounded-md bg-teal-100 p-4"
          size="xs"
          color="none"
          onClick={() => setExpandGptSummary((e) => !e)}
        >
          <Col className="gap-2 p-2">
            <Row className="items-center gap-2">
              {expandGptSummary ? (
                <ChevronUpIcon className="h-5 w-5" />
              ) : (
                <ChevronDownIcon className="h-5 w-5" />
              )}
              <div className="text-lg">Comments summary</div>
            </Row>
            <div
              className={clsx(
                'whitespace-pre-line text-left text-sm',
                !expandGptSummary && 'line-clamp-3'
              )}
            >
              {staticContract.gptCommentSummary}
            </div>
          </Col>
        </Button>
      )}

      {allComments.length > 0 && (
        <Row className="justify-end">
          <Tooltip text={sortTooltip}>
            <Row className="items-center gap-1">
              <span className="text-ink-400 text-sm">Sort by:</span>
              <DropdownMenu
                items={generateFilterDropdownItems(
                  sorts.map((s, i) => ({
                    label: getSortLabel(s),
                    value: i + '',
                  })),
                  (value: string) => {
                    const i = parseInt(value)
                    setSortIndex(i)
                    console.log(i)
                    refreezeIds()
                    track('change-comments-sort', {
                      sort: sorts[i],
                      contractSlug: staticContract.slug,
                      contractName: staticContract.question,
                      totalComments: allComments.length,
                      totalUniqueTraders: staticContract.uniqueBettorCount,
                    })
                  }
                )}
                buttonContent={
                  <Row className="text-ink-600 min-w-[5rem] items-center text-sm">
                    <span className="whitespace-nowrap">
                      {getSortLabel(sort)}
                    </span>
                    <ChevronDownIcon className="h-4 w-4" />
                  </Row>
                }
                menuWidth={'w-36'}
                selectedItemName={sort}
                closeOnClick
              />
            </Row>
          </Tooltip>
        </Row>
      )}

      <CommentEditedContext.Provider value={onCommentEdited}>
        {pinnedComments.map((comment) => (
          <div key={comment.id} className={'pt-3'}>
            <ParentFeedComment
              comment={comment}
              playContract={staticContract}
              liveContract={liveContract}
              trackingLocation={'contract page'}
              seeReplies={false}
              numReplies={0}
              isPinned
              blockedUserIds={blockedUserIds}
            />
          </div>
        ))}

        {isLoadingHighlightedComment ? (
          <Col className="h-32 items-center justify-center">
            <LoadingIndicator />
          </Col>
        ) : (
          parentComments.map((parent) => (
            <FeedCommentThread
              key={parent.id}
              playContract={staticContract}
              liveContract={liveContract}
              parentComment={parent}
              threadComments={commentsByParent[parent.id] ?? []}
              trackingLocation={'contract page'}
              idInUrl={highlightCommentId}
              showReplies={
                !isBountiedQuestion ||
                (!!user && user.id === staticContract.creatorId)
              }
              childrenBountyTotal={
                staticContract.outcomeType == 'BOUNTIED_QUESTION'
                  ? childrensBounties[parent.id]
                  : undefined
              }
              bets={bets?.filter(
                (b: Bet) =>
                  b.replyToCommentId &&
                  [parent]
                    .concat(commentsByParent[parent.id] ?? [])
                    .map((c) => c.id)
                    .includes(b.replyToCommentId)
              )}
              blockedUserIds={blockedUserIds}
            />
          ))
        )}
      </CommentEditedContext.Provider>
      <div className="relative w-full">
        <VisibilityObserver
          onVisibilityUpdated={onVisibilityUpdated}
          className="pointer-events-none absolute bottom-0 h-[75vh]"
        />
      </div>
      {loading && (
        <Col className="h-32 items-center justify-center">
          <LoadingIndicator />
        </Col>
      )}
    </Col>
  )
})
