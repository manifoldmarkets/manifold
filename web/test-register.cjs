// Lets `node --test` load this package's TypeScript and its components:
//   node -r ./test-register.cjs --test <file>      (from web/)
// TypeScript is transpiled without type checking (`yarn typecheck:web` does
// that) and the tsconfig path aliases (`web/…`, `common/…`) resolve.
require('ts-node').register({
  transpileOnly: true,
  compilerOptions: { module: 'commonjs', moduleResolution: 'node' },
})
require('tsconfig-paths/register')

// Icons are imported as .svg files, which only the Next build understands.
require.extensions['.svg'] = (module) => {
  module.exports = { __esModule: true, default: () => null }
}
