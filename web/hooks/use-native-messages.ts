import { useEffect } from 'react'
import { MesageTypeMap, nativeToWebMessageType } from 'common/native-message'
import {
  isFramedDocument,
  readNativeMessage,
} from 'web/lib/native/native-message-source'

export const useNativeMessages = <T extends nativeToWebMessageType>(
  messageTypes: T[],
  onMessageReceived: (type: T, data: MesageTypeMap[T]) => void
) => {
  const handleNativeMessage = async (e: Event) => {
    // 'message' events on window also come from any frame embedded in the page
    // and any window holding a reference to this one. Only the app shell may
    // drive these handlers.
    const { ReactNativeWebView } = window as Window & {
      ReactNativeWebView?: unknown
    }
    const message = readNativeMessage(e as MessageEvent, ReactNativeWebView)
    if (!message) return
    const type = message.type as T
    console.log('Received native event type: ', type)
    if (messageTypes.includes(type)) {
      onMessageReceived(type, message.data as MesageTypeMap[T])
    }
  }

  useEffect(() => {
    // The shell talks to the page it loaded. A copy of the site inside a frame
    // (an embed) is not that page, so it does not listen at all.
    if (isFramedDocument(window)) return
    document.addEventListener('message', handleNativeMessage)
    window.addEventListener('message', handleNativeMessage)
    return () => {
      document.removeEventListener('message', handleNativeMessage)
      window.removeEventListener('message', handleNativeMessage)
    }
  }, [])
}
