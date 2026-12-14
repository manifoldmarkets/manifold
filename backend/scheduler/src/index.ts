import * as fs from 'fs'
import * as path from 'path'
import * as Handlebars from 'handlebars'
import * as express from 'express'
import { sortBy } from 'lodash'
import { createSchedulerConsoleAuth } from './console-auth'
import { LOCAL_ONLY, isProd, log } from 'shared/utils'
import { createJobs, getSchedulerJobSet } from './jobs'
import { MINUTE_MS } from 'common/util/time'
import { initFirebase, initSecrets } from './utils'
import { METRIC_WRITER } from 'shared/monitoring/metric-writer'
import { startLogCountFlusher } from 'shared/ops-digest'
import {
  exitOnStartupFailure,
  logUnhandledRejections,
} from 'shared/monitoring/unhandled-rejections'

// A job that fails is already caught and logged by the job runner. This is for
// a promise some job started and did not wait for: logged, not fatal, so it
// cannot end every other job in flight. See
// shared/monitoring/unhandled-rejections.ts.
logUnhandledRejections()

if (!LOCAL_ONLY) {
  initFirebase()
}

const PORT = (process.env.PORT ? parseInt(process.env.PORT) : null) || 8080

function loadTemplate(filename: string) {
  const p = path.join(__dirname, './templates', filename)
  return Handlebars.compile(fs.readFileSync(p, 'utf8'))
}
const indexTemplate = loadTemplate('index.hbs')

async function start() {
  if (LOCAL_ONLY) {
    log.info(
      'Scheduler starting in LOCAL_ONLY mode, skipping secrets and metrics.'
    )
  } else {
    await initSecrets()
    METRIC_WRITER.start()
    // For the daily ops digest (send-ops-digest on the main instance).
    startLogCountFlusher(`scheduler-${getSchedulerJobSet()}`)
  }

  const app = express()

  const prod = isProd()
  app.use(
    createSchedulerConsoleAuth(
      process.env.SCHEDULER_AUTH_PASSWORD,
      prod ? 'scheduler.manifold.markets' : 'scheduler.dev.manifold.markets'
    )
  )
  app.use(express.json())

  const jobSet = getSchedulerJobSet()
  const jobs = createJobs(jobSet)
  const jobsByName = Object.fromEntries(jobs.map((j) => [j.name, j]))
  log.info(`Loaded ${jobs.length} job(s) for job set '${jobSet}'.`, {
    names: Object.keys(jobsByName),
  })

  app.get('/', (_req: express.Request, res: express.Response) => {
    const now = Date.now()
    const timeZone = 'America/Los_Angeles'
    const jobsData = jobs.map((j) => {
      const currentRun = j.currentRun()
      const currentRunStart = currentRun
        ? new Date(currentRun.getTime()).toLocaleString('en-US', {
            timeZone,
            hour12: true,
            timeZoneName: 'short',
          })
        : null
      const currentRunDurationMins = currentRun
        ? Math.ceil((now - currentRun.getTime()) / MINUTE_MS)
        : null
      const nextRun = j.nextRun()
      const nextRunStart = nextRun
        ? new Date(nextRun.getTime()).toLocaleString('en-US', {
            timeZone,
            hour12: true,
            timeZoneName: 'short',
          })
        : null
      const nextRunInMins = nextRun
        ? Math.ceil((nextRun.getTime() - now) / MINUTE_MS)
        : null
      return {
        name: j.name,
        pattern: j.getPattern(),
        running: j.isBusy(),
        paused: (j as any)._states.paused,
        status: (j as any)._states.paused
          ? 'paused'
          : j.currentRun()
          ? 'running'
          : 'waiting',
        currentRunStart,
        currentRunDurationMins,
        nextRunStart,
        nextRunInMins,
      }
    })
    const sortedJobsData = sortBy(
      jobsData,
      (j) => (j.running ? 0 : 1),
      (j) => j.currentRunStart,
      (j) => j.name
    )
    res.set('Content-Type', 'text/html')
    res.status(200).send(
      indexTemplate({
        env: isProd() ? 'Prod' : 'Dev',
        jobs: sortedJobsData,
      })
    )
  })

  app.post(
    '/jobs/:name/trigger',
    (req: express.Request, res: express.Response) => {
      const job = jobsByName[req.params.name]
      if (job == null) {
        res.status(400).json({ success: false, err: 'Invalid job name.' })
        return
      }
      job.trigger()
      res.status(200).json({ success: true })
    }
  )

  app.post(
    '/jobs/:name/pause',
    (req: express.Request, res: express.Response) => {
      const job = jobsByName[req.params.name]
      if (job == null) {
        res.status(400).json({ success: false, err: 'Invalid job name.' })
        return
      }
      job.pause()
      res.status(200).json({ success: true })
    }
  )

  app.post(
    '/jobs/:name/resume',
    (req: express.Request, res: express.Response) => {
      const job = jobsByName[req.params.name]
      if (job == null) {
        res.status(400).json({ success: false, err: 'Invalid job name.' })
        return
      }
      job.resume()
      res.status(200).json({ success: true })
    }
  )

  const server = app.listen(PORT, () => {
    log.info(
      `Running in ${isProd() ? 'prod' : 'dev'} listening on port ${PORT}.`
    )
  })

  process.on('SIGTERM', () => {
    log.info('Received SIGTERM.')
    server.close((err?: Error) => {
      process.exit(err ? 1 : 0)
    })
  })
}

// A failed start still ends the process, so the container is started again.
start().catch(exitOnStartupFailure)
