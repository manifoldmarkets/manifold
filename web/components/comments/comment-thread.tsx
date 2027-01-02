import { useEvent } from 'client-common/hooks/use-event'
import clsx from 'clsx'
import { Bet } from 'common/bet'
import { ContractComment } from 'common/comment'
import { buildReplyTree, countReplies } from 'common/comment-tree'
import { Contract } from 'common/contract'
import { uniq } from 'lodash'
import { useMemo, useState } from 'react'
import { Col } from '../layout/col'
import {
  FeedComment,
  ParentFeedComment,
  ReplyToUserInfo,
  roundThreadColor,
  straightThreadColor,
} from './comment'
import { ContractCommentInput } from './comment-input'
import { CommentReplyTree } from './comment-reply-tree'
import { ReplyToggle } from './reply-toggle'

export function FeedCommentThread(props: {
  playContract: Contract
  liveContract: Contract
  threadComments: ContractComment[]
  parentComment: ContractComment
  trackingLocation: string
  inTimeline?: boolean
  idInUrl?: string
  showReplies?: boolean
  childrenBountyTotal?: number
  className?: string
  bets?: Bet[]
  blockedUserIds?: string[]
}) {
  const {
    playContract,
    liveContract,
    threadComments,
    parentComment,
    trackingLocation,
    inTimeline,
    idInUrl,
    showReplies,
    childrenBountyTotal,
    className,
    bets,
    blockedUserIds,
  } = props
  const [replyToUserInfo, setReplyToUserInfo] = useState<ReplyToUserInfo>()

  const idInThisThread =
    idInUrl && threadComments.map((comment) => comment.id).includes(idInUrl)

  const [seeReplies, setSeeReplies] = useState(
    !parentComment.hidden && (showReplies || !!idInThisThread)
  )

  const onSeeRepliesClick = useEvent(() => setSeeReplies(!seeReplies))
  const clearReply = useEvent(() => setReplyToUserInfo(undefined))

  // Replies whose own replies have been folded away
  const [collapsedIds, setCollapsedIds] = useState<string[]>([])
  const isCollapsed = (id: string) => collapsedIds.includes(id)
  const toggleCollapsed = (id: string) =>
    setCollapsedIds((ids) =>
      ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id]
    )

  const onReplyClick = useEvent((comment: ContractComment) => {
    setSeeReplies(true)
    setCollapsedIds((ids) => ids.filter((id) => id !== comment.id))
    setReplyToUserInfo({ id: comment.id, username: comment.userUsername })
  })

  const replyTree = buildReplyTree(threadComments)
  // The reply being answered, if the thread still shows it. Its input goes
  // under it; otherwise the input goes at the end of the thread.
  const answeredReply = threadComments.find(
    (c) => c.id === replyToUserInfo?.id && !c.deleted
  )

  // Get thread participant user IDs for mention prioritization (parent author first, then replies)
  const threadUserIds = useMemo(
    () =>
      uniq([
        parentComment.userId,
        ...threadComments.map((c) => c.userId),
      ]).filter((id) => id !== playContract.creatorId),
    [parentComment.userId, threadComments, playContract.creatorId]
  )

  const replyInput = replyToUserInfo && (
    <div className="stop-prop flex">
      <div
        className={clsx(
          roundThreadColor,
          '-mt-3 ml-4 h-7 w-4 rounded-bl-xl border-b-2 border-l-2'
        )}
      />
      <ContractCommentInput
        key={replyToUserInfo.id}
        playContract={playContract}
        parentCommentId={replyToUserInfo.id}
        replyToUserInfo={replyToUserInfo}
        clearReply={clearReply}
        trackingLocation={trackingLocation}
        className="w-full min-w-0 grow"
        commentTypes={['comment']}
        autoFocus
        commenterUserIds={threadUserIds}
      />
    </div>
  )

  return (
    <Col className={clsx('mt-3 items-stretch gap-3', className)}>
      <ParentFeedComment
        key={parentComment.id}
        playContract={playContract}
        liveContract={liveContract}
        comment={parentComment}
        highlighted={idInUrl === parentComment.id}
        seeReplies={seeReplies}
        numReplies={threadComments.length}
        onSeeReplyClick={onSeeRepliesClick}
        onReplyClick={onReplyClick}
        trackingLocation={trackingLocation}
        inTimeline={inTimeline}
        childrenBountyTotal={childrenBountyTotal}
        bets={bets?.filter((bet) => bet.replyToCommentId === parentComment.id)}
        blockedUserIds={blockedUserIds}
      />
      {seeReplies && replyTree.length > 0 && (
        <div className="-mt-3">
          <CommentReplyTree
            nodes={replyTree}
            lineClassName={straightThreadColor}
            isCollapsed={isCollapsed}
            renderComment={(node) => {
              const { comment, children } = node
              return (
                <FeedComment
                  playContract={playContract}
                  liveContract={liveContract}
                  comment={comment}
                  highlighted={idInUrl === comment.id}
                  onReplyClick={onReplyClick}
                  trackingLocation={trackingLocation}
                  bets={bets?.filter(
                    (bet) => bet.replyToCommentId === comment.id
                  )}
                  hasShownReplies={
                    children.length > 0 && !isCollapsed(comment.id)
                  }
                  blockedUserIds={blockedUserIds}
                >
                  <ReplyToggle
                    seeReplies={!isCollapsed(comment.id)}
                    numComments={countReplies(node)}
                    onSeeReplyClick={() => toggleCollapsed(comment.id)}
                  />
                </FeedComment>
              )
            }}
            renderAfterReplies={(comment) =>
              comment.id === answeredReply?.id && (
                <div className="pt-3">{replyInput}</div>
              )
            }
          />
        </div>
      )}

      {!(seeReplies && answeredReply) && replyInput}
    </Col>
  )
}
