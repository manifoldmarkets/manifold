import { ChatMessage } from 'common/chat-message'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useIsVisible } from 'web/hooks/use-is-visible'
import { forEach, last } from 'lodash'
import { HOUR_MS, MINUTE_MS } from 'common/util/time'
import { richTextToString } from 'common/util/parse'

export const usePaginatedScrollingMessages = (
  realtimeMessages: ChatMessage[] | undefined,
  userId: string | undefined
) => {
  const messagesPerPage = 50
  const initialScroll = useRef(realtimeMessages === undefined)
  const outerDiv = useRef<HTMLDivElement | null>(null)
  const innerDiv = useRef<HTMLDivElement | null>(null)
  // Where the reader was when older messages were asked for.
  const oldScrollTop = useRef<number>()
  const [page, setPage] = useState(1)
  const [prevInnerDivHeight, setPrevInnerDivHeight] = useState<number>()
  const total = realtimeMessages?.length ?? 0
  const shown = Math.min(messagesPerPage * page, total)
  const { ref: topVisibleRef } = useIsVisible(
    () => {
      if (shown < total) {
        oldScrollTop.current = outerDiv.current?.scrollTop ?? 0
        setPrevInnerDivHeight(innerDiv.current?.clientHeight)
      }
      setPage(page + 1)
    },
    false,
    // The element to watch is only drawn once the messages are in.
    realtimeMessages !== undefined
  )

  const [showMessages, setShowMessages] = useState(false)
  const messages = useMemo(
    () => (realtimeMessages ?? []).slice(0, shown).reverse(),
    [realtimeMessages?.length, shown]
  )
  useEffect(() => {
    const outerDivHeight = outerDiv?.current?.clientHeight ?? 0
    const innerDivHeight = innerDiv?.current?.clientHeight ?? 0
    const outerDivScrollTop = outerDiv?.current?.scrollTop ?? 0
    // For the private messages page a tolerance of 0 suffices, but for some reason the tv page requires a tolerance of 43
    const tolerance = 43
    const difference = prevInnerDivHeight
      ? prevInnerDivHeight - outerDivHeight - outerDivScrollTop
      : 0
    const isScrolledToBottom = difference <= tolerance
    // Not after loading older ones: the browser may have moved the scroll itself
    // by now, which can pass for the bottom.
    if (
      oldScrollTop.current === undefined &&
      (!prevInnerDivHeight || isScrolledToBottom || initialScroll.current) &&
      realtimeMessages
    ) {
      outerDiv?.current?.scrollTo({
        top: innerDivHeight! - outerDivHeight!,
        left: 0,
        // The first time at once: gliding there would pass the top, which would
        // count as having scrolled up for older messages.
        behavior:
          prevInnerDivHeight && !initialScroll.current ? 'smooth' : 'auto',
      })
      setShowMessages(true)
      initialScroll.current = false
    } else if (oldScrollTop.current !== undefined) {
      // Loaded more messages, scroll to old top
      const height =
        innerDivHeight! - prevInnerDivHeight! + oldScrollTop.current
      outerDiv?.current?.scrollTo({
        top: height,
        left: 0,
        behavior: 'auto',
      })
      oldScrollTop.current = undefined
    } else if (last(messages)?.userId === userId) {
      // Sent a message, scroll to bottom
      outerDiv?.current?.scrollTo({
        top: innerDivHeight! - outerDivHeight!,
        left: 0,
        behavior: 'smooth',
      })
    }

    setPrevInnerDivHeight(innerDivHeight)
  }, [messages])
  return { topVisibleRef, showMessages, messages, outerDiv, innerDiv }
}

export const useGroupedMessages = (messages: ChatMessage[]) => {
  return useMemo(() => {
    // Group messages created within a short time of each other.
    const tempGrouped: ChatMessage[][] = []
    let systemStatusGroup: ChatMessage[] = []

    forEach(messages, (message, i) => {
      const isSystemStatus = message.visibility === 'system_status'
      const systemType = systemStatusType(message)
      if (isSystemStatus && systemType === 'left') return

      if (i === 0) {
        if (isSystemStatus) systemStatusGroup.push(message)
        else tempGrouped.push([message])
      } else {
        const prevMessage = messages[i - 1]
        const timeDifference = Math.abs(
          message.createdTime - prevMessage.createdTime
        )
        const creatorsMatch = message.userId === prevMessage.userId
        const isMatchingPrevSystemStatus =
          prevMessage.visibility === 'system_status' &&
          systemStatusType(prevMessage) === systemType

        if (isSystemStatus) {
          // Check if the current message should be grouped with the previous system_status message(s)
          if (isMatchingPrevSystemStatus && timeDifference < 4 * HOUR_MS) {
            systemStatusGroup.push(message)
          } else {
            if (systemStatusGroup.length > 0) {
              tempGrouped.push([...systemStatusGroup])
              systemStatusGroup = []
            }
            systemStatusGroup.push(message)
          }
        } else if (
          timeDifference < 2 * MINUTE_MS &&
          creatorsMatch &&
          !isMatchingPrevSystemStatus
        ) {
          last(tempGrouped)?.push(message)
        } else {
          if (systemStatusGroup.length > 0) {
            tempGrouped.push([...systemStatusGroup])
            systemStatusGroup = []
          }
          tempGrouped.push([message])
        }
      }
    })

    if (systemStatusGroup.length > 0) tempGrouped.push(systemStatusGroup)

    return tempGrouped
  }, [messages])
}
const systemStatusType = (message: ChatMessage) => {
  const chatContent = richTextToString(message.content)
  return chatContent.includes('left the chat')
    ? 'left'
    : chatContent.includes('joined the chat')
    ? 'joined'
    : 'other'
}
