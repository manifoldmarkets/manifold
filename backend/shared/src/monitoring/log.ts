import { format } from 'node:util'
import { isError, pick, omit } from 'lodash'
import { dim, red, yellow } from 'colors/safe'
import { getMonitoringContext } from './context'
import { isSensitiveHeaderName, REDACTED } from './redact'
import { countLogLine } from './log-counts'

// mapping JS log levels (e.g. functions on console object) to GCP log levels
const JS_TO_GCP_LEVELS = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
} as const

const JS_LEVELS = Object.keys(JS_TO_GCP_LEVELS) as LogLevel[]
const DEFAULT_LEVEL = 'info'
const IS_GCP = process.env.GOOGLE_CLOUD_PROJECT != null

// keys to put in front to categorize a log line in the console
const DISPLAY_CATEGORY_KEYS = ['endpoint', 'job'] as const

// keys to ignore when printing out log details in the console
const DISPLAY_EXCLUDED_KEYS = ['traceId', 'baseEndpoint'] as const

export type LogLevel = keyof typeof JS_TO_GCP_LEVELS
export type LogDetails = Record<string, unknown>
export type TextLogger = (msg: unknown, ...args: unknown[]) => void
export type StructuredLogger = (msg: unknown, props?: LogDetails) => void
export type Logger = TextLogger & {
  [Property in LogLevel]: StructuredLogger
}

function toString(obj: unknown) {
  if (isError(obj)) {
    return obj.stack ?? obj.message // stack is formatted like "Error: message\n[stack]"
  } else {
    return String(obj)
  }
}

function stringify(input: unknown, rootKey = '') {
  const ancestors: { value: object; json: object }[] = []
  return JSON.stringify(input, function (key, value: unknown) {
    if (value != null && isSensitiveHeaderName(key || rootKey)) return REDACTED
    if (typeof value === 'bigint') return value.toString()
    if (typeof value !== 'object' || value === null) return value

    // Keep only the current parents so shared references can be logged twice.
    while (ancestors.length && ancestors[ancestors.length - 1].json !== this)
      ancestors.pop()
    if (ancestors.some((parent) => parent.value === value)) return '[Circular]'
    const json = isError(value)
      ? {
          // custom enumerable properties on error, like e.g. status code on APIErrors
          ...value,
          // these properties aren't enumerable so we need to include them explicitly
          // see https://stackoverflow.com/questions/18391212/
          name: value.name,
          message: value.message,
          stack: value.stack,
        }
      : value
    ancestors.push({ value, json })
    return json
  })
}

function ts() {
  return `[${new Date().toISOString()}]`
}

// handles both the cases where someone wants to write unstructured
// stream-of-consciousness console logging like log('count:', 1, 'user': u)
// and also structured key/value logging with severity
function writeLog(
  level: LogLevel,
  msg: unknown,
  opts?: { props?: LogDetails; rest?: unknown[] }
) {
  try {
    const { props, rest } = opts ?? {}
    const contextData = getMonitoringContext()
    // util.format prints object arguments before the output JSON can see them.
    // Check each one first and use a redacted copy only if it holds a credential.
    const args = rest?.map((arg) => {
      if (typeof arg !== 'object' || arg === null) return arg
      try {
        const json = stringify(arg)
        return json?.includes(REDACTED) ? JSON.parse(json) : arg
      } catch {
        return '[unloggable object]'
      }
    })
    const message = format(toString(msg), ...(args ?? []))
    const data = { ...(contextData ?? {}), ...(props ?? {}) }
    // For the daily ops digest: every ERROR and digest-tagged WARNING. Its
    // own guard, so counting can never stop the line being written.
    try {
      countLogLine(level, message, data)
    } catch {
      // ignore
    }
    if (IS_GCP) {
      const severity = JS_TO_GCP_LEVELS[level]
      const output: LogDetails = {
        severity,
        port: process.env.PORT ?? 'unknown',
        message,
        ...data,
      }
      if (msg instanceof Error) {
        // record error properties in GCP if you just do log(err)
        output['error'] = msg
      }
      console.log(stringify(output))
    } else {
      const category = Object.values(pick(data, DISPLAY_CATEGORY_KEYS)).join()
      const categoryLabel = category ? dim(category) + ' ' : ''
      const details = Object.entries(
        omit(data, [...DISPLAY_CATEGORY_KEYS, ...DISPLAY_EXCLUDED_KEYS])
      ).map(([key, value]) => `\n  ${key}: ${stringify(value, key)}`)
      const result = `${dim(ts())} ${categoryLabel}${message}${details}`
      if (level === 'error') {
        return console.error(red(result))
      } else if (level === 'warn') {
        return console.warn(yellow(result))
      } else if (level === 'debug') {
        return console.debug(dim(result))
      } else {
        return console[level](result)
      }
    }
  } catch (e) {
    console.error('Could not write log output.', e)
  }
}

export function getLogger(): Logger {
  const logger = ((msg: unknown, ...rest: unknown[]) =>
    writeLog(DEFAULT_LEVEL, msg, { rest })) as Logger
  for (const level of JS_LEVELS) {
    logger[level] = (msg: unknown, props?: LogDetails) =>
      writeLog(level, msg, { props })
  }
  return logger
}

export const log = getLogger()
