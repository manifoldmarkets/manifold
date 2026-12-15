// Runs the rich text tests in components/editor (every *.test.ts and
// *.test.tsx there) with Node's test runner: `yarn test:editor`.
// They load real editor and renderer components, so they need the loader in
// test-register.cjs. Extra arguments go to `node --test`, for example
//   yarn test:editor --test-name-pattern="link marks"
const { spawnSync } = require('node:child_process')
const { readdirSync } = require('node:fs')
const { join } = require('node:path')

const dir = join('components', 'editor')
const files = readdirSync(join(__dirname, dir))
  .filter((name) => /\.test\.tsx?$/.test(name))
  .sort()
  .map((name) => join(dir, name))

if (files.length === 0) {
  console.error(`No test files found in web/${dir}`)
  process.exit(1)
}

const { status } = spawnSync(
  process.execPath,
  ['-r', './test-register.cjs', '--test', ...process.argv.slice(2), ...files],
  { cwd: __dirname, stdio: 'inherit' }
)
process.exit(status ?? 1)
