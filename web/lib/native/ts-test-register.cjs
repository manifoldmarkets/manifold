// Lets plain `node --test`, with no flags, run the TypeScript node:test suites
// around the native app bridge. That is how CI runs tests (root `yarn test`,
// Node 20), and the flag the suites' own headers use
// (--no-experimental-strip-types) does not exist there. Each suite has a
// .test.cjs entry that requires this file and then the suite.
const path = require('node:path')

process.env.TS_NODE_PROJECT = path.join(__dirname, '..', '..', 'tsconfig.json')
process.env.TS_NODE_TRANSPILE_ONLY = 'true'
process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({
  module: 'commonjs',
  moduleResolution: 'node',
})

// From 22.18 Node has a loader of its own for .ts files. ts-node would hand
// the file on to it, and it treats a file with imports as an ES module and
// knows nothing of the 'web/...' and 'common/...' paths. Without it ts-node
// compiles the file itself, which is what happens on Node 20 anyway.
delete require.extensions['.ts']
delete require.extensions['.tsx']

require('ts-node/register')
require('tsconfig-paths/register')
