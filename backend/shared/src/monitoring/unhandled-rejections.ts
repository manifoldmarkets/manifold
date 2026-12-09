import { log } from './log'
import { metrics } from './metrics'

// What happens to a promise rejection that nothing handles.
//
// Node's default is to end the process. For a server that is the wrong trade:
// one request that started a promise and did not wait for it (a notification
// write, a cache refresh) can take down every other request in flight, every
// open websocket and, on the scheduler, every other running job. By the time
// the rejection is reported the failed operation is already over, so a restart
// buys little.
//
// So the long-running servers log it and carry on. Carrying on is not the same
// as being fine: whatever the abandoned code was going to do next did not
// happen, and anything it kept in memory may be stale. It is a bug each time,
// and the log line and the counter are how it gets found. Search the logs for
// UNHANDLED_REJECTION_MESSAGE, or watch process/unhandled_rejections.
//
// This is only about rejected promises. An exception thrown outside any
// promise (uncaughtException) still ends the process, as before.
export const UNHANDLED_REJECTION_MESSAGE = 'Unhandled promise rejection'

export const handleUnhandledRejection = (reason: unknown) => {
  // Nothing in here may throw: an exception inside this handler would itself
  // be uncaught and end the process.
  try {
    metrics.inc('process/unhandled_rejections')
    const isError = reason instanceof Error
    log.error(UNHANDLED_REJECTION_MESSAGE, {
      error: isError ? reason.message : String(reason),
      errorName: isError ? reason.name : typeof reason,
      stack: isError ? reason.stack : undefined,
    })
  } catch (loggingError) {
    try {
      console.error(UNHANDLED_REJECTION_MESSAGE, reason, loggingError)
    } catch {
      // Give up quietly.
    }
  }
}

let registered = false

// Call once, first thing, in a long-running server's entry point.
export const logUnhandledRejections = () => {
  if (registered) return
  registered = true
  process.on('unhandledRejection', handleUnhandledRejection)
}

// For the entry point's own startup promise. A server that failed to start
// must still exit, so that whatever supervises it starts it again; with the
// handler above in place it would otherwise stay up without ever listening.
export const exitOnStartupFailure = (error: unknown) => {
  try {
    log.error('Startup failed. Exiting.', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    })
  } catch {
    // Exit regardless.
  }
  process.exit(1)
}
