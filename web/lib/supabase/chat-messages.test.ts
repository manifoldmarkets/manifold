// Scrolling up in a chat shows older messages. Run from web/:
//   node -r ./test-register.cjs --test lib/supabase/chat-messages.test.ts
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import type { ChatMessage } from 'common/chat-message'
import {
  mountComponent,
  openPage,
  settled,
  unmountAll,
} from 'web/lib/native/test-page'
import { usePaginatedScrollingMessages } from './chat-messages'

const VIEW = 700
const ROW = 40
const MARKER = 200

// Newest first, as the chats get them.
const all = Array.from(
  { length: 251 },
  (_, i) => ({ id: 251 - i, userId: 'them' } as unknown as ChatMessage)
)

let page: ReturnType<typeof openPage>
let look: (() => void) | undefined

beforeEach(() => {
  page = openPage()
  page.window.innerHeight = VIEW
})
afterEach(async () => {
  await unmountAll()
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
  look = undefined
  page.close()
})

const openChat = async (received: ChatMessage[] | undefined) => {
  let shown: ChatMessage[] = []
  const height = () => Math.max(shown.length * ROW, ROW)
  let glideTo: number | undefined
  const outer = {
    clientHeight: VIEW,
    scrollTop: 0,
    scrollTo: (to: ScrollToOptions) => {
      const top = Math.max(0, Math.min(to.top!, height() - VIEW))
      if (to.behavior === 'smooth') glideTo = top
      else outer.scrollTop = top
    },
  }
  const inner = Object.defineProperty({}, 'clientHeight', { get: height })
  const marker = { getBoundingClientRect: () => ({ height: 4 }) }
  Object.assign(globalThis, {
    IntersectionObserver: class {
      seen?: boolean
      constructor(
        readonly onChange: (entries: { isIntersecting: boolean }[]) => void
      ) {}
      observe() {
        look = () => {
          const { scrollTop } = outer
          const seen = scrollTop <= MARKER && MARKER <= scrollTop + VIEW
          if (seen !== this.seen) this.onChange([{ isIntersecting: seen }])
          this.seen = seen
        }
      }
      unobserve() {
        look = undefined
      }
    },
  })

  const { rerender } = await mountComponent(() => {
    const chat = usePaginatedScrollingMessages(received, 'me')
    // Browsers keep what is on screen in place when rows are added above it.
    if (shown.length && outer.scrollTop > 0)
      outer.scrollTop += chat.messages.indexOf(shown[0]) * ROW
    shown = chat.messages
    chat.outerDiv.current = outer as unknown as HTMLDivElement
    chat.innerDiv.current = inner as HTMLDivElement
    // The pages draw the marker together with the messages.
    chat.topVisibleRef.current = (received &&
      marker) as unknown as HTMLDivElement
    return null
  })
  const frame = async () => {
    await settled(() => look?.())
    // A smooth scroll has only started when the first frame is drawn.
    outer.scrollTop = glideTo ?? outer.scrollTop
    glideTo = undefined
    await settled(() => look?.())
  }
  await frame()
  return {
    receive: async (messages: ChatMessage[]) => {
      received = messages
      await rerender()
      await frame()
    },
    scrollTo: async (top: number) => {
      outer.scrollTop = top
      await frame()
    },
    // The oldest message there is, and the one at the top of the screen.
    oldest: () => Number(shown[0].id),
    reading: () => Number(shown[Math.round(outer.scrollTop / ROW)].id),
    atBottom: () => outer.scrollTop === height() - VIEW,
  }
}

for (const { visit, row } of [
  { visit: 'first', row: 5 },
  { visit: 'later', row: 5 },
  // A flick or the Home key gets past the marker in one go.
  { visit: 'later', row: 2 },
  { visit: 'later', row: 0 },
]) {
  test(`older messages load on a ${visit} visit, from row ${row}`, async () => {
    // Later visits start with the messages saved in the browser.
    const chat = await openChat(
      visit === 'first' ? undefined : all.slice(1, 101)
    )
    if (visit === 'first') await chat.receive(all.slice(1, 101))
    assert.equal(chat.oldest(), 201)
    assert.ok(chat.atBottom())

    await chat.scrollTo(row * ROW)
    assert.equal(chat.oldest(), 151)
    // Still at the message that was at the top of the screen.
    assert.equal(chat.reading(), 201 + row)

    // With nothing older to show, getting to the top moves nothing, and nor
    // does the next message to arrive.
    await chat.scrollTo(3 * ROW)
    assert.equal(chat.reading(), 154)
    await chat.receive(all.slice(0, 101))
    assert.equal(chat.oldest(), 151)
    assert.equal(chat.reading(), 154)
  })
}
