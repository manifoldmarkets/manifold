const test = require('node:test')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const assert = require('node:assert/strict')
const { readSportsSwitch } = require('./read-sports-switch.cjs')

const flag = 'NEXT_PUBLIC_SPORTS_BDL_ENABLED'
const template = (...items) => ({
  name: 'template',
  properties: { metadata: { items } },
})
const modern = (value) => ({ key: 'container-env', value })
const declaration = (containers) => ({
  key: 'gce-container-declaration',
  value: JSON.stringify({ spec: { containers } }),
})

test('reads both switch values from API templates and scheduler VMs', () => {
  for (const value of ['true', 'false']) {
    const metadata = {
      items: [modern('OTHER=true\r\n' + flag + '=' + value + '\r\n')],
    }
    assert.equal(
      readSportsSwitch({ name: 'scheduler', metadata }, 'scheduler'),
      value
    )
    assert.equal(readSportsSwitch(template(...metadata.items), 'api'), value)
  }
})

test('a deployment predating the switch inherits the runtime default', () => {
  assert.equal(readSportsSwitch(template(modern('OTHER=true')), 'api'), 'false')
  assert.equal(readSportsSwitch({ name: 'scheduler' }, 'scheduler'), 'false')
})

test('legacy YAML reads the intended container and accepts a single renamed container', () => {
  const env = [{ name: flag, value: 'true' }]
  const item = declaration([{ name: 'sidecar' }, { name: 'api', env }])
  assert.equal(readSportsSwitch(template(item), 'api'), 'true')
  const yaml =
    'spec:\n  containers:\n  - name: old-api\n    env:\n    - name: ' +
    flag +
    '\n      value: "true"\n'
  assert.equal(
    readSportsSwitch(template({ ...item, value: yaml }), 'api'),
    'true'
  )
  assert.throws(() => readSportsSwitch(template(item), 'scheduler'))
})

test('overlapping metadata follows the active launcher during migration', () => {
  const old = declaration([
    { name: 'api', env: [{ name: flag, value: 'false' }] },
  ])
  const newer = modern(flag + '=true')
  const launcher = readFileSync(
    join(__dirname, '../deploy/cos-container-startup.sh'),
    'utf8'
  )
  const startup = {
    key: 'startup-script',
    value: launcher.replace(/\r?\n/g, '\r\n'),
  }
  const unused = {
    key: 'startup-script',
    value: 'unused() {\nENV_LINES=$(md container-env)\n}',
  }
  assert.throws(() => readSportsSwitch(template(old, newer, unused), 'api'))
  assert.equal(readSportsSwitch(template(old, newer), 'api'), 'false')
  assert.equal(readSportsSwitch(template(old, newer, startup), 'api'), 'true')
  const remote = { key: 'startup-script-url', value: 'gs://example/startup.sh' }
  assert.throws(() => readSportsSwitch(template(old, newer, remote), 'api'))
  assert.equal(
    readSportsSwitch(template(old, modern(flag + '=false'), remote), 'api'),
    'false'
  )
})

test('ambiguous, malformed and unreadable values refuse inheritance', () => {
  for (const resource of [
    {},
    template(modern(flag + '=tr ue')),
    template(modern(flag + '=true\n' + flag + '=false')),
    template({ key: 'gce-container-declaration', value: 'bad: [yaml' }),
    template({ key: 'container-env', value: null }),
  ]) {
    assert.throws(() => readSportsSwitch(resource, 'api'))
  }
})
