/** Calls run(notBefore) once a read can include a trade made at tradeTime:
 * delayMs after it. Trades made while a call waits share one more, timed for
 * the latest of them, so steady trading gets one call per delay and a trade
 * waits at most two delays for its call. */
export const createTradeRefreshTimer = (
  delayMs: number,
  run: (notBefore: number) => void,
  now: () => number = () => Date.now()
) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  // The latest trade not yet called for.
  let next: number | undefined
  let disposed = false
  const schedule = (tradeTime: number) => {
    if (disposed) return
    next = Math.max(next ?? tradeTime, tradeTime)
    if (timer !== undefined) return
    const notBefore = next + delayMs
    next = undefined
    timer = setTimeout(() => {
      timer = undefined
      run(notBefore)
      if (next !== undefined) schedule(next)
    }, Math.max(0, notBefore - now()))
  }
  const dispose = () => {
    disposed = true
    clearTimeout(timer)
  }
  return { schedule, dispose }
}

/** Calls reload delayMs after a trade, one call at a time: trades made while
 * one waits or runs get exactly one more after it, so each call can land and
 * steady trading can't pile them up. reload must not reject. */
export const createSerialReloader = (
  delayMs: number,
  reload: () => Promise<void>
) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let again = false
  let disposed = false
  const schedule = () => {
    if (disposed) return
    if (timer !== undefined || running) {
      again = true
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      running = true
      reload().finally(() => {
        running = false
        if (again) {
          again = false
          schedule()
        }
      })
    }, delayMs)
  }
  const dispose = () => {
    disposed = true
    clearTimeout(timer)
  }
  return { schedule, dispose }
}
