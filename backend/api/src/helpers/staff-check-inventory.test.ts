// An API key is an ordinary key, whoever holds it: an admin's or mod's key
// must never carry their powers. This test reads the API source and finds
// every file that asks whether an account is an admin or mod. Each one must
// pass one of these:
//   1. Every route the file serves refuses an ordinary staff key before the
//      handler runs (keyRefusedOnRoute).
//   2. The file checks for a signed-in session where staff get more.
//   3. It is listed in REVIEWED with the reason a key gains nothing from it.
// It is a tripwire, not a proof. If it fails after you add a staff check,
// add the session check next to it (requireSignedInSession or
// hasModeratorSession), or list the file below with its reason.
jest.mock('firebase-admin', () => ({ auth: () => ({}) }))
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: false,
  log: Object.assign(jest.fn(), { info: jest.fn(), warn: jest.fn() }),
  getUnbannedPrivateUserByKey: jest.fn(),
  isApiKeyFresh: jest.fn(),
}))

import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'
import { sortBy } from 'lodash'

import { API, type APIPath } from 'common/api/schema'
import { keyRefusedOnRoute } from './endpoint'

const API_SRC = join(__dirname, '..')
const SHARED_SRC = join(__dirname, '../../../shared/src')
const BACKEND = join(__dirname, '../../..')

// Asks about an account's staff role, or calls a helper that does.
const STAFF_CHECK =
  /\b(isAdminId|isModId|isSweepstakesModId|throwErrorIfNotAdmin|throwErrorIfNotMod|canStaffAddSportsAnswers|isPerpManager|requirePerpManager|setPerpConfig|addManagedPerpSubsidy)\(|\b(MOD_IDS|SWEEPSTAKES_MOD_IDS|adminIds)\b/
const SESSION_CHECK =
  /requireSignedInSession\(|hasModeratorSession\(|creds\??\.kind|\bstaffPowers\b|\bstaffOverrides\b/

// Files with a staff check that a key gains nothing from, and why.
const REVIEWED: Record<string, string> = {
  'api/src/block-user.ts': 'Checks the account being blocked.',
  'api/src/buy-charity-giveaway-tickets.ts': 'Refuses admins.',
  'api/src/buy-sweepstakes-tickets.ts': 'Refuses admins.',
  'api/src/claim-free-sweepstakes-ticket.ts': 'Refuses admins.',
  'api/src/create-private-user-message-channel.ts':
    'Checks the recipients: anyone may message admins.',
  'api/src/create-private-user-message.ts':
    'Checks the recipients: anyone may message admins.',
  'api/src/get-posts.ts': 'Ranks posts written by admins. Not the caller.',
  'shared/src/cpmm-multi-2-conversion/run.ts':
    'A local script checks its operator. No route reaches it.',
  'shared/src/feed-analytics.ts': 'Leaves staff out of analytics counts.',
  'shared/src/surface-funnel-analytics.ts':
    'Leaves staff out of analytics counts.',
  'shared/src/helpers/auth.ts':
    'Defines throwErrorIfNotAdmin and throwErrorIfNotMod. Callers are checked here.',
  'shared/src/helpers/on-create-user.ts':
    'Words the welcome message by who sends it.',
  'shared/src/helpers/super-ban.ts': 'Refuses to ban an admin: the target.',
  'shared/src/perps/manage-config.ts':
    'Called from update-perp-config, which needs a session unless the caller is the MNX account.',
  'shared/src/perps/manage-subsidy.ts':
    'Called from add-perp-subsidy, which needs a session unless the caller is the MNX account.',
  'shared/src/perps/management-auth.ts':
    'Defines requirePerpManager. Callers are checked here.',
  'shared/src/social-posts.ts':
    'Checks who hid a comment, to decide whether it shows on Yap.',
  'shared/src/txn/run-txn.ts':
    'An admin sender may move zero or less. Routes validate amounts as positive; managram needs a session for less than 10.',
}

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)
      ? [path]
      : []
  })

const name = (path: string) => relative(BACKEND, path).replace(/\\/g, '/')

const code = (path: string) =>
  readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => !/^\s*(import\b|\/\/|\*|\/\*)/.test(line))
    .join('\n')

// routes.ts: which files serve each route. A route's handler is an imported
// function, or a small wrapper around one.
const routesSource = readFileSync(join(API_SRC, 'routes.ts'), 'utf8')
const fileOfSymbol: Record<string, string> = {}
for (const match of routesSource.matchAll(
  /import\s*\{([^}]+)\}\s*from\s*'(?:\.\/|api\/)([^']+)'/g
)) {
  for (const part of match[1].split(',')) {
    const symbol = part
      .trim()
      .split(/\s+as\s+/)
      .pop()
    if (symbol) fileOfSymbol[symbol] = `api/src/${match[2]}.ts`
  }
}
const handlersSource = routesSource.slice(
  routesSource.indexOf('export const handlers')
)
const routeKeys = [
  ...handlersSource.matchAll(/^\s*(?:'([^']+)'|([A-Za-z0-9_]+))\s*:/gm),
].filter((match) => (match[1] ?? match[2]) in API)
const routesOfFile: Record<string, APIPath[]> = {}
const mappedRoutes = new Set<string>()
routeKeys.forEach((match, i) => {
  const route = (match[1] ?? match[2]) as APIPath
  const handler = handlersSource.slice(
    match.index + match[0].length,
    routeKeys[i + 1]?.index
  )
  for (const symbol of handler.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
    const file = fileOfSymbol[symbol]
    if (!file) continue
    mappedRoutes.add(route)
    ;(routesOfFile[file] ??= []).push(route)
  }
})

it('finds the file behind every route', () => {
  const unmapped = Object.keys(API).filter((route) => !mappedRoutes.has(route))
  expect(unmapped).toEqual([])
})

it('keeps every staff check out of reach of an API key', () => {
  const unguarded = [...sourceFiles(API_SRC), ...sourceFiles(SHARED_SRC)]
    .filter((path) => {
      const source = code(path)
      if (!STAFF_CHECK.test(source)) return false
      if (SESSION_CHECK.test(source)) return false
      const routes = routesOfFile[name(path)] ?? []
      const everyRouteRefusesKeys =
        routes.length > 0 &&
        routes.every((route) => keyRefusedOnRoute(route, 'an-admin-or-mod'))
      return !everyRouteRefusesKeys
    })
    .map(name)

  expect(sortBy(unguarded)).toEqual(sortBy(Object.keys(REVIEWED)))
})
