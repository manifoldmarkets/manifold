// Entry for `node --test` in CI (root `yarn test:web-auth`). See ts-test-register.cjs.
require('./ts-test-register.cjs')
require('./server-auth.test.ts')
require('./google-onetap-login.test.ts')
