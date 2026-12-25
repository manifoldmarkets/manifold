// An upload that stops getting anywhere is given up, as sending a comment
// waits for its picture.
//
// Run: `yarn test:editor` at the repo root or in web/.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { reload, restoreModules, standIn } from 'web/lib/native/test-page'

// Node's own types here predate mock.timers.
const { timers } = mock as unknown as {
  timers: {
    enable: (options: { apis: string[] }) => void
    tick: (ms: number) => void
    reset: () => void
  }
}

type Snapshot = { bytesTransferred: number; totalBytes: number; state: string }

let task: {
  cancelled: boolean
  sent: (bytes: number) => void
  complete: () => void
}
let getAddress: () => Promise<string>
let uploads: typeof import('web/lib/firebase/storage')

beforeEach(async () => {
  timers.enable({ apis: ['setTimeout'] })
  getAddress = async () => 'https://example.com/x.png'
  standIn({
    'web/lib/firebase/init': { storage: {}, privateStorage: {} },
    'firebase/storage': {
      ref: () => ({}),
      getDownloadURL: () => getAddress(),
      uploadBytesResumable: () => {
        let onChange: (snapshot: Snapshot) => void
        let onError: (error: Error) => void
        let onDone: () => void
        task = {
          cancelled: false,
          sent: (bytesTransferred) =>
            onChange({ bytesTransferred, totalBytes: 100, state: 'running' }),
          complete: () => onDone(),
        }
        return {
          snapshot: { ref: {} },
          cancel: () => {
            task.cancelled = true
            onError(new Error('canceled'))
          },
          on: (
            _event: string,
            change: typeof onChange,
            error: typeof onError,
            done: typeof onDone
          ) => {
            onChange = change
            onError = error
            onDone = done
            return () => {}
          },
        }
      },
    },
  })
  reload('web/lib/firebase/storage')
  uploads = await import('web/lib/firebase/storage')
})

afterEach(() => {
  timers.reset()
  restoreModules()
})

const picture = () => new File(['x'], 'x.png', { type: 'image/png' })

// Starts the upload and keeps how it ended.
const start = async (upload: () => Promise<string>) => {
  const result: { end?: string } = {}
  upload().then(
    (url) => (result.end = url),
    (error) => (result.end = `failed: ${error.message ?? error}`)
  )
  await settle()
  return result
}
const settle = () => new Promise((done) => setImmediate(done))
const wait = async (seconds: number) => {
  timers.tick(seconds * 1000)
  await settle()
}

test('given up after a minute without progress', async () => {
  const upload = await start(() => uploads.uploadPublicImage('ann', picture()))
  await wait(59)
  task.sent(10)
  await wait(59)
  assert.equal(upload.end, undefined)
  // A new try starts from the beginning. That is no progress.
  task.sent(5)
  await wait(1)
  assert.match(upload.end ?? '', /^failed: .*not getting through/)
  assert.equal(task.cancelled, true)
})

test('a slow upload that keeps moving is not cut off', async () => {
  const upload = await start(() => uploads.uploadPublicImage('ann', picture()))
  for (let bytes = 1; bytes <= 100; bytes++) {
    await wait(50)
    task.sent(bytes)
  }
  task.complete()
  await settle()
  assert.equal(upload.end, 'https://example.com/x.png')
  await wait(600)
  assert.equal(task.cancelled, false)
})

test('stored, but its address never comes or is refused', async () => {
  getAddress = () => new Promise(() => {})
  const waiting = await start(() => uploads.uploadPublicImage('ann', picture()))
  task.complete()
  await wait(60)
  assert.match(waiting.end ?? '', /^failed/)

  getAddress = () => Promise.reject(new Error('refused'))
  const refused = await start(() => uploads.uploadPublicImage('ann', picture()))
  task.complete()
  await settle()
  assert.equal(refused.end, 'failed: refused')
})

test('identity documents have no such limit', async () => {
  const upload = await start(() =>
    uploads.uploadPrivateImage('ann', picture(), 'front.png')
  )
  await wait(600)
  assert.equal(upload.end, undefined)
})
