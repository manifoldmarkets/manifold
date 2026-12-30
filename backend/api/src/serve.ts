import * as admin from 'firebase-admin'
import { getLocalEnv, initAdmin } from 'shared/init-admin'
import { loadSecretsToEnv, getServiceAccountCredentials } from 'common/secrets'
import { LOCAL_DEV, LOCAL_ONLY, log } from 'shared/utils'
import { METRIC_WRITER } from 'shared/monitoring/metric-writer'
import { startStallWatchdog } from 'shared/monitoring/stall-watchdog'
import { startLogCountFlusher } from 'shared/ops-digest'
import {
  exitOnStartupFailure,
  logUnhandledRejections,
} from 'shared/monitoring/unhandled-rejections'
import { initCaches } from 'shared/init-caches'
import { listen as webSocketListen } from 'shared/websockets/server'
import { app } from './app'
import { authenticateWebsocket } from './helpers/websocket-auth'

// This file is the entry point of the write process and of each read worker
// (pm2 runs it for both). A promise rejection nothing handled is logged, not
// fatal: see shared/monitoring/unhandled-rejections.ts.
logUnhandledRejections()

if (!LOCAL_ONLY) {
  // Normal mode: initialize Firebase and GCP services
  log('Api server starting up...')

  if (LOCAL_DEV) {
    initAdmin()
  } else {
    const projectId = process.env.GOOGLE_CLOUD_PROJECT
    admin.initializeApp({
      projectId,
      storageBucket: `${projectId}.appspot.com`,
    })
  }

  METRIC_WRITER.start()
  startStallWatchdog()
} else {
  log('Api server starting up in LOCAL_ONLY mode...')
}

const DB_RESPONSE_TIMEOUT = 30_000

// How long an idle HTTP connection is kept open for the next request. Google's
// load balancer keeps its connections to a backend for a fixed 600 seconds, so
// ours must last longer. If we close one first (Node's default is 5 seconds),
// a request sent on it at that moment is lost and the balancer answers with an
// error of its own.
//   "Timeouts" in https://cloud.google.com/load-balancing/docs/https
// headersTimeout can stay as it is: on Node 20 it times a request that is
// arriving, not an idle connection.
const KEEP_ALIVE_TIMEOUT_MS = 620_000

const startupProcess = async () => {
  if (LOCAL_ONLY) {
    log('LOCAL_ONLY mode: skipping Secret Manager, using env vars directly.')
  } else {
    const credentials = LOCAL_DEV
      ? getServiceAccountCredentials(getLocalEnv())
      : undefined
    await loadSecretsToEnv(credentials)
    log('Secrets loaded.')
    // For the daily ops digest, which the main scheduler sends.
    startLogCountFlusher(process.env.READ_ONLY ? 'api-read' : 'api')
  }

  log('Starting server <> postgres timeout')
  const timeoutId = setTimeout(() => {
    log.error(
      `Server hasn't heard from postgres in ${DB_RESPONSE_TIMEOUT}ms. Exiting.`
    )
    throw new Error('Server startup timed out')
  }, DB_RESPONSE_TIMEOUT)

  if (LOCAL_ONLY) {
    // Skip cache initialization in local mode
    clearTimeout(timeoutId)
    log('LOCAL_ONLY mode: skipping cache initialization.')
  } else {
    await initCaches(timeoutId)
    log('Caches loaded.')
  }

  const PORT = process.env.PORT ?? 8088
  const httpServer = app.listen(PORT, () => {
    log.info(`Serving API on port ${PORT}.`)
  })
  httpServer.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS

  if (!process.env.READ_ONLY) {
    webSocketListen(httpServer, '/ws', authenticateWebsocket)
    log.info('Web socket server listening on /ws')
  }

  log('Server started successfully')
}
// A failed start still ends the process, so pm2 starts it again.
startupProcess().catch(exitOnStartupFailure)
