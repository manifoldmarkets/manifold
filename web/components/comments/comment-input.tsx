import {
  commentToSocialRichContent,
  SocialRichContent,
  socialRichContentToText,
} from 'common/social-rich-content'
import { richTextToString } from 'common/util/parse'
import { RepostModal } from './repost-modal'
import { PaperAirplaneIcon, ShieldCheckIcon } from '@heroicons/react/solid'
import { ShieldCheckIcon as ShieldCheckOutlineIcon } from '@heroicons/react/outline'
import { Editor } from '@tiptap/react'
import { useEvent } from 'client-common/hooks/use-event'
import clsx from 'clsx'
import { Answer } from 'common/answer'
import { Bet } from 'common/bet'
import { ContractComment, MAX_COMMENT_LENGTH } from 'common/comment'
import { Contract } from 'common/contract'
import { canPostSocially, User } from 'common/user'
import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { BiRepost } from 'react-icons/bi'
import { NewAccountGateNotice } from 'web/components/user/new-account-gate-notice'
import { useAdminOrMod } from 'web/hooks/use-admin'
import { contractMentionSuggestion } from 'web/components/editor/contract-mention/contract-mention-suggestion'
import { Tooltip } from 'web/components/widgets/tooltip'
import { useAnswer } from 'web/hooks/use-answers'
import { isBlocked, usePrivateUser, useUser } from 'web/hooks/use-user'
import { useDisplayUserById } from 'web/hooks/use-user-supabase'
import { api, APIError } from 'web/lib/api/api'
import { firebaseLogin } from 'web/lib/firebase/users'
import { track } from 'web/lib/service/analytics'
import { safeLocalStorage } from 'web/lib/util/local'
import { linkifyEnd } from '../editor/utils'
import { CommentOnAnswer } from '../feed/comment-on-answer'
import { Row } from '../layout/row'
import { Avatar } from '../widgets/avatar'
import { TextEditor, useTextEditor } from '../widgets/editor'
import { LoadingIndicator } from '../widgets/loading-indicator'
import { ReplyToUserInfo } from './comment'
import { ReplyToBetRow } from './comment-header'

export function CommentInput(props: {
  replyToUserInfo?: ReplyToUserInfo
  // Reply to another comment
  parentCommentId?: string
  onSubmitComment: (
    editor: Editor,
    type: CommentType,
    clearInput: () => void,
    isModComment: boolean
  ) => Promise<void>
  // unique id for autosave
  pageId: string
  className?: string
  blocked?: boolean
  placeholder?: string
  commentTypes: CommentType[]
  autoFocus: boolean
  onClearInput?: () => void
  priorityUserIds?: string[] // user IDs to prioritize in mention suggestions (e.g., contract creator first, then commenters)
  // Market creators can always comment on their own markets (create-comment
  // exempts them from the new-account gate too).
  skipNewAccountGate?: boolean
  // Mods and admins can mark a comment as a mod comment before sending it
  canPostAsMod?: boolean
}) {
  const {
    parentCommentId,
    replyToUserInfo,
    onSubmitComment,
    pageId,
    className,
    blocked,
    autoFocus,
    placeholder = 'What is your prediction?',
    commentTypes,
    onClearInput,
    priorityUserIds,
    skipNewAccountGate,
    canPostAsMod,
  } = props
  const user = useUser()

  const key = `comment ${pageId} ${parentCommentId ?? ''}`
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isModComment, setIsModComment] = useState(false)

  const editor = useTextEditor({
    key,
    size: 'sm',
    max: MAX_COMMENT_LENGTH,
    placeholder,
    className: isSubmitting ? '!text-ink-400' : '',
    priorityUserIds,
  })

  const submitComment = useEvent(async (type: CommentType) => {
    if (!editor || editor.isEmpty || isSubmitting) return
    if (type === 'repost' && canPostAsMod && isModComment) return
    setIsSubmitting(true)
    if (!user) {
      track('sign in to comment')
      // Rejects when they close the sign-in window, or it is blocked.
      await firebaseLogin().catch((e) => console.error(e))
      setIsSubmitting(false)
      return
    }
    linkifyEnd(editor)

    try {
      const clearInput = () => {
        if (!editor.isDestroyed) editor.commands.clearContent(true)
        // Force clear save, because it can fail if the editor unmounts.
        safeLocalStorage?.removeItem(`text ${key}`)
        onClearInput?.()
        // Mod comments are opt-in for each market comment.
        setIsModComment(false)
      }
      await onSubmitComment?.(
        editor,
        type,
        clearInput,
        !!canPostAsMod && isModComment
      )
      // Sharing opens a second composer; keep the original draft until published.
      if (type === 'repost') return
      clearInput()
    } catch (e) {
      console.error(e)
      if (e instanceof APIError) {
        toast.error(e.message)
      } else toast.error('Error submitting. Try again?')
    } finally {
      setIsSubmitting(false)
    }
  })

  if (user?.isBannedFromPosting) return <></>

  // Market and post comments share the new-account social gate.
  if (user && !skipNewAccountGate && !canPostSocially(user))
    return (
      <NewAccountGateNotice
        user={user}
        action="Commenting"
        className={className}
      />
    )

  return blocked ? (
    <div className={'text-ink-500 mb-3 text-sm'}>
      You blocked the creator or they blocked you, so you can't comment.
    </div>
  ) : (
    <Row className={clsx(className, 'mb-2 w-full gap-1 sm:gap-2')}>
      <div className="isolate shrink-0">
        <Avatar
          avatarUrl={user?.avatarUrl}
          username={user?.username}
          size="sm"
          entitlements={user?.entitlements}
          displayContext="market_comments"
        />
      </div>
      <CommentInputTextArea
        editor={editor}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={autoFocus}
        replyTo={replyToUserInfo}
        user={user}
        submit={submitComment}
        isSubmitting={isSubmitting}
        commentTypes={commentTypes}
        modComment={
          canPostAsMod
            ? { on: isModComment, setOn: setIsModComment }
            : undefined
        }
      />
    </Row>
  )
}
const emojiMenuActive = (view: { state: any }) => {
  const regex = /^emoji\$.*$/ // emoji$ can have random numbers following it....❤️ tiptap
  let active = false

  for (const key in view.state) {
    if (regex.test(key)) {
      active = (view.state as any)[key].active
      if (active) break
    }
  }

  return active
}

// "@name " and nothing else, as pressing Reply leaves the box. Pressing it on
// someone else then replaces the name.
const holdsOnlyAName = ({ state: { doc } }: Editor) => {
  const line = doc.firstChild
  return (
    doc.childCount === 1 &&
    line?.firstChild?.type.name === 'mention' &&
    (line.childCount === 1 ||
      (line.childCount === 2 && line.child(1).text?.trim() === ''))
  )
}

export type CommentType = 'comment' | 'repost' | 'top-level-post'
export function CommentInputTextArea(props: {
  user: User | undefined | null
  replyTo?: { id: string; username: string }
  editor: Editor | null
  submit?: (type: CommentType) => void
  isSubmitting: boolean
  submitOnEnter?: boolean
  autoFocus: boolean
  hideToolbar?: boolean
  commentTypes?: CommentType[]
  modComment?: { on: boolean; setOn: (on: boolean) => void }
}) {
  const {
    user,
    hideToolbar,
    submitOnEnter,
    editor,
    submit,
    isSubmitting,
    autoFocus,
    replyTo,
    commentTypes = ['comment'],
    modComment,
  } = props
  const modCommentOn = !!modComment?.on
  // The picture is put in the text when its upload is done. Until then the
  // text would go out without it, so sending waits.
  const isUploading = !!editor?.storage.upload.mutation.isLoading
  const canSend = !isSubmitting && !isUploading
  useEffect(() => {
    editor?.setEditable(!isSubmitting)
  }, [isSubmitting, editor])

  useEffect(() => {
    if (!editor) return

    // Submit on ctrl+enter or mod+enter key
    editor.setOptions({
      editorProps: {
        handleKeyDown: (view, event) => {
          // Enter goes to the market list first, once there is something after
          // the "%". The list stays active until the end of the line, with or
          // without a market to pick, so that is no reason not to send.
          const marketList = contractMentionSuggestion.pluginKey?.get(
            view.state
          )
          if (
            event.key === 'Enter' &&
            marketList?.getState(view.state)?.query &&
            marketList?.props.handleKeyDown?.call(marketList, view, event)
          )
            return true

          if (
            event.key === 'Enter' &&
            !event.shiftKey &&
            (!submitOnEnter ? event.ctrlKey || event.metaKey : true) &&
            // mention list is closed
            !(view.state as any).mention$.active &&
            // emoji list is closed
            !emojiMenuActive(view)
          ) {
            if (!editor.storage.upload.mutation.isLoading)
              submit?.(commentTypes[0])
            event.preventDefault()
            return true
          }
          return false
        },
      },
    })
  }, [editor])

  useEffect(() => {
    if (!editor) return
    // insert at mention and focus
    if (replyTo && (editor.isEmpty || holdsOnlyAName(editor))) {
      editor
        .chain()
        .setContent({
          type: 'mention',
          attrs: { label: replyTo.username, id: replyTo.id },
        })
        .insertContent(' ')
        .focus(undefined, { scrollIntoView: false })
        .run()
    }
  }, [replyTo, editor])

  useEffect(() => {
    if (editor && autoFocus) editor.commands.focus('end')
  }, [editor, autoFocus])

  return (
    <TextEditor
      editor={editor}
      simple
      hideToolbar={hideToolbar}
      className={clsx(
        modCommentOn &&
          '!border-purple-400 focus-within:!border-purple-500 focus-within:!ring-purple-500'
      )}
    >
      <Row className={''}>
        {user && canSend && submit && commentTypes.includes('repost') && (
          <Tooltip
            text={
              modCommentOn
                ? 'Turn off mod comment to post to Yap'
                : 'Post to Yap'
            }
            className={'mt-2'}
          >
            <button
              aria-label="Post to Yap"
              disabled={!editor || editor.isEmpty || modCommentOn}
              className="text-ink-500 hover:text-ink-700 active:bg-ink-300 disabled:text-ink-300 px-2 transition-colors"
              onClick={() => submit('repost')}
            >
              <BiRepost className="h-7 w-7" />
            </button>
          </Tooltip>
        )}
        {modComment && !isSubmitting && submit && (
          <Tooltip
            text={
              modCommentOn
                ? 'Posting as a mod comment'
                : 'Post as a mod comment'
            }
            className="flex"
          >
            <button
              aria-label="Post as a mod comment"
              aria-pressed={modCommentOn}
              className={clsx(
                'px-2 transition-colors',
                modCommentOn
                  ? 'text-purple-600 hover:text-purple-800 dark:text-purple-400 dark:hover:text-purple-300'
                  : 'text-ink-500 hover:text-ink-700'
              )}
              onClick={() => modComment.setOn(!modCommentOn)}
            >
              {modCommentOn ? (
                <ShieldCheckIcon className="h-6 w-6" />
              ) : (
                <ShieldCheckOutlineIcon className="h-6 w-6" />
              )}
            </button>
          </Tooltip>
        )}
        {canSend &&
          submit &&
          (commentTypes[0] === 'comment' ||
            commentTypes[0] === 'top-level-post') && (
            <button
              aria-label="Send"
              className={clsx(
                'active:bg-ink-300 disabled:text-ink-300 px-4 transition-colors',
                modCommentOn
                  ? 'text-purple-600 hover:text-purple-800 dark:text-purple-400 dark:hover:text-purple-300'
                  : 'text-ink-500 hover:text-ink-700'
              )}
              disabled={!editor || editor.isEmpty}
              onClick={() => submit(commentTypes[0])}
            >
              <PaperAirplaneIcon className="m-0 h-[25px] w-[22px] rotate-90 p-0" />
            </button>
          )}

        {submit && !canSend && (
          <LoadingIndicator
            size={'md'}
            className={'px-4'}
            spinnerColor="border-ink-500"
          />
        )}
      </Row>
    </TextEditor>
  )
}

export function ContractCommentInput(props: {
  playContract: Contract
  autoFocus: boolean
  className?: string
  replyTo?: Answer | Bet
  replyToUserInfo?: ReplyToUserInfo
  parentCommentId?: string
  clearReply?: () => void
  trackingLocation: string
  onSubmit?: (comment: ContractComment) => void
  commentTypes: CommentType[]
  onClearInput?: () => void
  commenterUserIds?: string[] // user IDs of commenters to prioritize in mentions (after creator)
}) {
  const {
    playContract,
    autoFocus,
    replyTo,
    parentCommentId,
    className,
    clearReply,
    trackingLocation,
    onSubmit,
    commentTypes,
    onClearInput,
    commenterUserIds,
  } = props
  const user = useUser()
  const privateUser = usePrivateUser()
  const isAdminOrMod = useAdminOrMod()
  const isReplyToBet = replyTo && 'amount' in replyTo
  const isReplyToAnswer = replyTo && !isReplyToBet
  const replyToUserInfo =
    useDisplayUserById(replyTo?.userId) ?? props.replyToUserInfo
  const [socialDraft, setSocialDraft] = useState<{
    text: string
    richContent: SocialRichContent | null
    onPosted: () => void
  }>()
  const onSubmitComment = useEvent(
    async (
      editor: Editor,
      type: CommentType,
      clearInput: () => void,
      isModComment: boolean
    ) => {
      if (!user) return

      let comment: ContractComment | undefined
      if (type === 'comment') {
        comment = await api('comment', {
          contractId: playContract.id,
          content: editor.getJSON(),
          replyToAnswerId: isReplyToAnswer ? replyTo.id : undefined,
          replyToCommentId: parentCommentId,
          replyToBetId: isReplyToBet ? replyTo.id : undefined,
          isModComment: isModComment || undefined,
        })
      } else {
        const json = editor.getJSON()
        const richContent = commentToSocialRichContent(json)
        setSocialDraft({
          text: richContent
            ? socialRichContentToText(richContent)
            : richTextToString(json),
          richContent,
          onPosted: () => {
            clearInput()
            clearReply?.()
          },
        })
        return
      }
      clearReply?.()
      onSubmit?.(comment)
      await track(type, {
        location: trackingLocation,
        replyTo: isReplyToBet
          ? 'bet'
          : isReplyToAnswer
          ? 'answer'
          : replyToUserInfo
          ? 'user'
          : undefined,
        commentId: comment.id,
        contractId: playContract.id,
      })
    }
  )

  const { answer: betAnswer } = useAnswer(
    isReplyToBet ? replyTo.answerId : undefined
  )

  return (
    <>
      {isReplyToBet ? (
        <ReplyToBetRow
          commenterIsBettor={replyTo?.userId === user?.id}
          betAmount={replyTo.amount}
          betOutcome={replyTo.outcome}
          bettorId={replyTo.userId}
          betOrderAmount={replyTo.orderAmount}
          betLimitProb={replyTo.limitProb}
          betAnswer={betAnswer}
          contract={playContract}
          clearReply={clearReply}
        />
      ) : replyTo ? (
        <CommentOnAnswer answer={replyTo} clear={clearReply} />
      ) : null}

      {socialDraft !== undefined && (
        <RepostModal
          playContract={playContract}
          bet={isReplyToBet ? replyTo : undefined}
          replyToCommentId={parentCommentId}
          initialText={socialDraft.text}
          initialRichContent={socialDraft.richContent}
          onPosted={socialDraft.onPosted}
          open
          setOpen={(open) => {
            if (!open) setSocialDraft(undefined)
          }}
        />
      )}
      <CommentInput
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={autoFocus}
        replyToUserInfo={replyToUserInfo}
        parentCommentId={parentCommentId}
        onSubmitComment={onSubmitComment}
        pageId={playContract.id + commentTypes.join(', ')}
        className={className}
        blocked={isBlocked(privateUser, playContract.creatorId)}
        placeholder={
          replyTo || parentCommentId
            ? 'Write a reply ...'
            : playContract.outcomeType === 'BOUNTIED_QUESTION'
            ? 'Write an answer or comment'
            : undefined
        }
        commentTypes={commentTypes}
        onClearInput={onClearInput}
        priorityUserIds={[playContract.creatorId, ...(commenterUserIds ?? [])]}
        skipNewAccountGate={user?.id === playContract.creatorId}
        canPostAsMod={isAdminOrMod}
      />
    </>
  )
}
