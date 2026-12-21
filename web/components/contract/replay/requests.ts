// Some mobile browsers support fetch cancellation but not the newer static
// AbortSignal methods. Keep the deadline and close-dialog cancellation in both.
export function replaySignal(parent: AbortSignal, ms: number) {
  if (parent.aborted) return parent
  if (
    typeof AbortSignal.any === 'function' &&
    typeof AbortSignal.timeout === 'function'
  )
    return AbortSignal.any([parent, AbortSignal.timeout(ms)])

  const request = new AbortController()
  const abort = () => {
    clearTimeout(timer)
    parent.removeEventListener('abort', abort)
    request.abort()
  }
  const timer = setTimeout(abort, ms)
  parent.addEventListener('abort', abort, { once: true })
  return request.signal
}

export function checkReplayAbort(signal: AbortSignal) {
  if (signal.aborted)
    throw signal.reason ?? new DOMException('Replay cancelled', 'AbortError')
}

export async function finalizeReplay(
  out: { finalize: () => Promise<void> },
  signal: AbortSignal,
  file?: { close: () => Promise<void> },
  onCommit?: () => void
) {
  checkReplayAbort(signal)
  await out.finalize()
  // Finalizing the container can take seconds. A direct save is still
  // reversible until close() commits the writable to the chosen path.
  checkReplayAbort(signal)
  if (file) {
    onCommit?.()
    await file.close()
  }
}
