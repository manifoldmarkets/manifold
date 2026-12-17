// An API key is an ordinary key, whoever holds it: an admin's or mod's key
// must never carry their powers. This test reads the source and finds every
// file that asks whether an account is an admin or mod, and every route file
// that calls a helper which grants staff powers by default. Each one must
// pass one of these:
//   1. Every route the file serves refuses an ordinary staff key before the
//      handler runs (keyRefusedOnRoute).
//   2. The file checks for a signed-in session where staff get more.
//   3. It is listed in REVIEWED with the reason a key gains nothing from it.
// If it fails after you add a staff check, add the session check next to it
// (requireSignedInSession or hasModeratorSession), or list the file below
// with its reason.
//
// It is a tripwire, not a proof. It cannot see:
//   - A file with two staff checks and a session check on only one of them.
//   - Content a staff member made with their powers and edits later as its
//     author, such as an announcement or a mod comment. Those have their own
//     tests in staff-overrides.test.ts and market-comment-endpoints.test.ts.
//   - Routes in old-routes.ts. Their files are still read here, and pass only
//     with a session check or a reviewed reason.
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

const REPO = join(__dirname, '../../../..')
const API_SRC = join(REPO, 'backend/api/src')
const SHARED_SRC = join(REPO, 'backend/shared/src')
const COMMON_SRC = join(REPO, 'common/src')

// Asks about an account's staff role, in code or in SQL, or calls a helper
// that does.
const STAFF_CHECK =
  /\b(isAdminId|isModId|isSweepstakesModId|throwErrorIfNotAdmin|throwErrorIfNotMod|canStaffAddSportsAnswers|isPerpManager|requirePerpManager|setPerpConfig|addManagedPerpSubsidy|getIsAdmin|is_admin)\(|\b(MOD_IDS|SWEEPSTAKES_MOD_IDS|adminIds)\b/
// Helpers that grant staff powers unless the caller passes staffPowers or
// staffOverrides. Jobs and scripts rely on that default. A route must not, so
// this is checked in the API's own files only.
const STAFF_BY_DEFAULT =
  /\b(resolveMarketHelper|unresolveInTransaction|canUserAddGroupToMarket|getContractPrivacyWhereSQLFilter|createCommentOnContractNotification|getForYouSQL|basicSearchSQL|getSearchContractSQL|getSemanticSearchContractSQL)\(/
const SESSION_CHECK =
  /requireSignedInSession\(|requireSessionIfStaff\(|hasModeratorSession\(|creds\??\.kind|\bstaffPowers\b|\bstaffOverrides\b/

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
  'api/src/internal-sports-correction.ts':
    'An internal route that takes the service secret, not a key.',
  'api/src/on-create-comment-on-contract.ts':
    'Passes false for a comment made with a key (comment.isApi).',
  'common/src/api/user-types.ts':
    'Shows which accounts are admins and mods. Public.',
  'common/src/envs/constants.ts': 'Defines the role lists and their checks.',
  'common/src/envs/dev.ts': 'Lists the dev admins.',
  'common/src/envs/prod.ts': 'Lists the admins.',
  'common/src/sports.ts':
    'Defines canStaffAddSportsAnswers. Callers are checked here.',
  'common/src/supabase/is-admin.ts':
    'Defines getIsAdmin. Callers are checked here.',
  'shared/src/cpmm-multi-2-conversion/run.ts':
    'A local script checks its operator. No route reaches it.',
  'shared/src/feed-analytics.ts': 'Leaves admins out of analytics counts.',
  'shared/src/surface-funnel-analytics.ts':
    'Leaves admins out of analytics counts.',
  'shared/src/helpers/auth.ts':
    'Defines throwErrorIfNotAdmin and throwErrorIfNotMod. Callers are checked here.',
  'shared/src/helpers/on-create-user.ts':
    'Words the welcome message by who sends it. No route calls it.',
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
    'An admin sender may move zero or less. No route lets a caller choose such an amount: liquidity, bounties and perps take positive amounts only.',
}

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)
      ? [path]
      : []
  })

const name = (path: string) =>
  relative(REPO, path)
    .replace(/\\/g, '/')
    .replace(/^backend\//, '')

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
  const unguarded = [
    ...sourceFiles(API_SRC),
    ...sourceFiles(SHARED_SRC),
    ...sourceFiles(COMMON_SRC),
  ]
    .filter((path) => {
      const source = code(path)
      const asksOrGrants =
        STAFF_CHECK.test(source) ||
        (path.startsWith(API_SRC) && STAFF_BY_DEFAULT.test(source))
      if (!asksOrGrants) return false
      if (SESSION_CHECK.test(source)) return false
      // The key of an admin or mod that is not a house account.
      const routes = routesOfFile[name(path)] ?? []
      const everyRouteRefusesKeys =
        routes.length > 0 &&
        routes.every((route) => keyRefusedOnRoute(route, 'an-admin-or-mod'))
      return !everyRouteRefusesKeys
    })
    .map(name)

  expect(sortBy(unguarded)).toEqual(sortBy(Object.keys(REVIEWED)))
})
