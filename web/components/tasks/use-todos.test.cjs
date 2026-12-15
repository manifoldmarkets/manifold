// Entry for `node --test` in CI (root `yarn test:web-tasks`). See ../../lib/native/ts-test-register.cjs.
require('../../lib/native/ts-test-register.cjs')
require('./use-todos.test.ts')
