// Entry for `node --test` in CI (root `yarn test:web-native`). See ../lib/native/ts-test-register.cjs.
require('../lib/native/ts-test-register.cjs')
require('./native-message-provider.test.ts')
