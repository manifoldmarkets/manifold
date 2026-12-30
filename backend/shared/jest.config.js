/** @type {import('ts-jest').JestConfigWithTsJest} */
const { pathsToModuleNameMapper } = require('ts-jest')
const { compilerOptions } = require('./tsconfig')
// API and scheduler regressions run here alongside the script regressions.
const paths = Object.assign({}, compilerOptions.paths, {
  'api/*': ['../api/src/*'],
  'scheduler/*': ['../scheduler/src/*'],
})

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: { baseUrl: __dirname, paths } }],
  },
  moduleNameMapper: pathsToModuleNameMapper(paths, {
    prefix: '<rootDir>/',
  }),
  testMatch: ['**/*.test.ts'],
  // Many tests start a database first. On a busy CI machine that can take longer
  // than Jest's 5 seconds.
  testTimeout: 30000,
}
