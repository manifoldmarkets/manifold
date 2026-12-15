jest.mock('./log', () => ({ log: { error: jest.fn() } }))
jest.mock('./metrics', () => ({ metrics: { inc: jest.fn() } }))

import { spawnSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as ts from 'typescript'
import { log } from './log'
import { metrics } from './metrics'
import {
  exitOnStartupFailure,
  handleUnhandledRejection,
  logUnhandledRejections,
  UNHANDLED_REJECTION_MESSAGE,
} from './unhandled-rejections'

const logged = () => jest.mocked(log.error).mock.calls

beforeEach(() => {
  jest.mocked(log.error).mockReset()
  jest.mocked(metrics.inc).mockReset()
})

test('the message to search the logs for is fixed', () => {
  // Alerts and saved log searches depend on this exact text.
  expect(UNHANDLED_REJECTION_MESSAGE).toBe('Unhandled promise rejection')
})

describe('handleUnhandledRejection', () => {
  test('logs the error with its message and stack, and counts it', () => {
    const error = new TypeError('the insert failed')
    handleUnhandledRejection(error)

    expect(logged()).toEqual([
      [
        UNHANDLED_REJECTION_MESSAGE,
        {
          error: 'the insert failed',
          errorName: 'TypeError',
          stack: error.stack,
        },
      ],
    ])
    expect(error.stack).toContain('unhandled-rejections.test')
    expect(metrics.inc).toHaveBeenCalledTimes(1)
    expect(metrics.inc).toHaveBeenCalledWith('process/unhandled_rejections')
  })

  test.each([
    ['a string', 'plain text', 'plain text', 'string'],
    ['undefined', undefined, 'undefined', 'undefined'],
    ['null', null, 'null', 'object'],
    ['a number', 42, '42', 'number'],
    ['an object', { code: 'E1' }, '[object Object]', 'object'],
  ])('logs a rejection whose reason is %s', (_, reason, text, kind) => {
    handleUnhandledRejection(reason)
    expect(logged()).toEqual([
      [
        UNHANDLED_REJECTION_MESSAGE,
        { error: text, errorName: kind, stack: undefined },
      ],
    ])
    expect(metrics.inc).toHaveBeenCalledTimes(1)
  })

  // A throw from inside the handler would be an uncaught exception, which
  // ends the process: the very thing the handler is there to prevent.
  describe('never throws', () => {
    let consoleError: jest.SpyInstance
    beforeEach(() => {
      consoleError = jest.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => consoleError.mockRestore())

    test('when the logger throws', () => {
      jest.mocked(log.error).mockImplementation(() => {
        throw new Error('logger is broken')
      })
      expect(() => handleUnhandledRejection(new Error('boom'))).not.toThrow()
      // It still says something, on the console.
      expect(consoleError).toHaveBeenCalledTimes(1)
      expect(consoleError.mock.calls[0][0]).toBe(UNHANDLED_REJECTION_MESSAGE)
    })

    test('when the metric counter throws', () => {
      jest.mocked(metrics.inc).mockImplementation(() => {
        throw new Error('metrics are broken')
      })
      expect(() => handleUnhandledRejection(new Error('boom'))).not.toThrow()
      expect(consoleError).toHaveBeenCalledTimes(1)
    })

    test('when the reason cannot be turned into text', () => {
      const hostile = Object.create(null)
      expect(() => handleUnhandledRejection(hostile)).not.toThrow()
    })

    test('when even the console throws', () => {
      jest.mocked(log.error).mockImplementation(() => {
        throw new Error('logger is broken')
      })
      consoleError.mockImplementation(() => {
        throw new Error('console is broken')
      })
      expect(() => handleUnhandledRejection(new Error('boom'))).not.toThrow()
    })
  })
})

describe('logUnhandledRejections', () => {
  const listeners = () => process.listeners('unhandledRejection')
  afterAll(() => {
    process.removeListener('unhandledRejection', handleUnhandledRejection)
  })

  test('registers the handler once, however often it is called, and nothing for uncaught exceptions', () => {
    const before = listeners().length
    const uncaughtBefore = process.listeners('uncaughtException').length

    logUnhandledRejections()
    logUnhandledRejections()
    logUnhandledRejections()

    expect(listeners().length).toBe(before + 1)
    expect(listeners()).toContain(handleUnhandledRejection)
    // An exception thrown outside a promise still ends the process.
    expect(process.listeners('uncaughtException').length).toBe(uncaughtBefore)
  })
})

describe('exitOnStartupFailure', () => {
  let exit: jest.SpyInstance
  beforeEach(() => {
    exit = jest
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit)
  })
  afterEach(() => exit.mockRestore())

  test('logs why and exits with a failure code', () => {
    const error = new Error('secrets did not load')
    exitOnStartupFailure(error)
    expect(logged()).toEqual([
      [
        'Startup failed. Exiting.',
        { error: 'secrets did not load', stack: error.stack },
      ],
    ])
    expect(exit).toHaveBeenCalledWith(1)
  })

  test('exits even when the logger throws', () => {
    jest.mocked(log.error).mockImplementation(() => {
      throw new Error('logger is broken')
    })
    exitOnStartupFailure('no reason given')
    expect(exit).toHaveBeenCalledWith(1)
  })
})

// The property that matters, in a real Node process: with the handler a
// rejection nobody handled is logged and the process lives; without it, Node
// ends the process. The helper is compiled here from its source, next to
// stand-ins for the logger and the counter, so this does not depend on a build.
describe('in a real process', () => {
  let dir: string

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'unhandled-rejections-'))
    const source = readFileSync(
      join(__dirname, 'unhandled-rejections.ts'),
      'utf8'
    )
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    })
    writeFileSync(join(dir, 'unhandled-rejections.js'), outputText)
    // Each stand-in prints one JSON line, so the test can read what happened.
    writeFileSync(
      join(dir, 'log.js'),
      `exports.log = { error: (message, props) =>
        console.log(JSON.stringify({ logged: message, error: props && props.error })) }`
    )
    writeFileSync(
      join(dir, 'metrics.js'),
      `exports.metrics = { inc: (type) => console.log(JSON.stringify({ counted: type })) }`
    )
    // Starts a promise that fails and is never awaited, as a request handler
    // with this kind of bug does, then reports whether it is still running.
    const script = (register: boolean) => `
      ${
        register
          ? `require('./unhandled-rejections.js').logUnhandledRejections()`
          : ''
      }
      Promise.reject(new Error('nobody awaited this'))
      setTimeout(() => console.log(JSON.stringify({ stillAlive: true })), 200)
    `
    writeFileSync(join(dir, 'with-handler.js'), script(true))
    writeFileSync(join(dir, 'without-handler.js'), script(false))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const run = (file: string) => {
    const result = spawnSync(process.execPath, [join(dir, file)], {
      encoding: 'utf8',
      timeout: 20_000,
    })
    const lines = result.stdout
      .split('\n')
      .filter((line) => line.trim().startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    return { status: result.status, lines, stderr: result.stderr }
  }

  test('without the handler, Node ends the process', () => {
    const { status, lines, stderr } = run('without-handler.js')
    expect(status).not.toBe(0)
    expect(lines).toEqual([])
    expect(stderr).toContain('nobody awaited this')
  })

  test('with the handler, the rejection is logged and counted and the process carries on', () => {
    const { status, lines } = run('with-handler.js')
    expect(lines).toEqual([
      { counted: 'process/unhandled_rejections' },
      { logged: UNHANDLED_REJECTION_MESSAGE, error: 'nobody awaited this' },
      { stillAlive: true },
    ])
    expect(status).toBe(0)
  })
})
