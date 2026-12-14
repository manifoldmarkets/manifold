import type { RequestHandler } from 'express'
import * as basicAuth from 'express-basic-auth'
import { log } from 'shared/monitoring/log'

export function createSchedulerConsoleAuth(
  password: string | undefined,
  realm: string
): RequestHandler {
  if (!password || [...password.trim()].length < 16) {
    const message =
      'Scheduler console disabled because SCHEDULER_AUTH_PASSWORD is not set to a usable value.'
    log.error(`${message} Scheduled jobs still run.`)
    return (_req, res) => {
      res.status(503).type('text/plain').send(message)
    }
  }

  return basicAuth({ users: { admin: password }, challenge: true, realm })
}
