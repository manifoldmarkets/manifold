// Which links can be embedded, and as what. From web/:
//   node -r ./test-register.cjs --test components/editor/embed-modal.test.tsx
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { embedCode } from './embed-modal'

const frame = (src: string) => `<iframe src="${src}"></iframe>`

test('every kind of YouTube link plays the same video', () => {
  for (const link of [
    'https://www.youtube.com/watch?v=dQw4w9-_XcQ',
    'https://www.youtube.com/watch?v=dQw4w9-_XcQ&t=42s',
    'https://youtube.com/watch?v=dQw4w9-_XcQ',
    'https://m.youtube.com/watch?v=dQw4w9-_XcQ&pp=ygUE',
    'https://m.youtube.com/watch?app=desktop&v=dQw4w9-_XcQ',
    'https://youtube.com/shorts/dQw4w9-_XcQ?si=a1B2c3',
    'https://m.youtube.com/shorts/dQw4w9-_XcQ',
    'https://www.youtube.com/live/dQw4w9-_XcQ?si=a1B2c3',
    'https://youtu.be/dQw4w9-_XcQ',
  ])
    assert.equal(
      embedCode(link),
      frame('https://www.youtube.com/embed/dQw4w9-_XcQ'),
      link
    )
})

test('a YouTube page that is not a video, or another site, is refused', () => {
  for (const link of [
    'https://www.youtube.com/@manifold',
    'https://m.youtube.com/playlist?list=PL123',
    'https://notyoutube.com/watch?v=dQw4w9-_XcQ',
    'https://example.com/youtube.com/shorts/dQw4w9-_XcQ',
  ])
    assert.equal(embedCode(link), null, link)
})

test('a FRED link shows its own chart', () => {
  assert.equal(
    embedCode('https://fred.stlouisfed.org/graph/?g=1dyEg'),
    frame('https://fred.stlouisfed.org/graph/graph-landing.php?g=1dyEg')
  )
  // It has no chart to show: these used to become a chart called "id".
  assert.equal(embedCode('https://fred.stlouisfed.org/graph/?id=GDP'), null)
})
