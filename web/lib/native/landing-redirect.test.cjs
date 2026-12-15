// Entry for `node --test` in CI (root `yarn test:web-native`). See ./ts-test-register.cjs.
require('./ts-test-register.cjs')
require('./landing-redirect.test.ts')
