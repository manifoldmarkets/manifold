// gcloud emits JSON. Legacy Compute Engine container declarations contain YAML.
const { readFileSync } = require('node:fs')
const { parse } = require('yaml')
const { join } = require('node:path')

const flag = 'NEXT_PUBLIC_SPORTS_BDL_ENABLED'

function switchValue(values) {
  if (!values.length) return 'false'
  if (values.length === 1 && ['true', 'false'].includes(values[0]))
    return values[0]
  throw new Error('Invalid sports switch')
}

function modernSwitch(env) {
  return switchValue(
    env
      .split(/\r?\n/)
      .filter((line) => line.startsWith(flag + '='))
      .map((line) => line.slice(flag.length + 1))
  )
}

function legacySwitch(declaration, service) {
  const containers = parse(declaration)?.spec?.containers
  if (!Array.isArray(containers))
    throw new Error('Invalid container declaration')
  const container =
    containers.find((item) => item.name === service) ??
    (containers.length === 1 ? containers[0] : undefined)
  if (!container) throw new Error('Ambiguous container')
  return switchValue(
    (container.env ?? [])
      .filter((item) => item.name === flag)
      .map((item) => String(item.value))
  )
}

function readSportsSwitch(resource, service) {
  if (!resource || typeof resource !== 'object' || !resource.name)
    throw new Error('Missing resource')
  const items = (resource.properties ?? resource).metadata?.items ?? []
  const entry = (key) => items.find((item) => item.key === key)
  const modern = entry('container-env')
  const legacy = entry('gce-container-declaration')
  if (!legacy) return modern ? modernSwitch(modern.value) : 'false'
  if (!modern) return legacySwitch(legacy.value, service)

  // During migration both metadata keys can exist. The boot configuration
  // determines which one is active. If the launcher is unfamiliar, a
  // disagreement requires an explicit value from the operator.
  const startup = entry('startup-script')?.value
  if (!startup && !entry('startup-script-url'))
    return legacySwitch(legacy.value, service)
  const deployedLauncher = readFileSync(
    join(__dirname, '../deploy/cos-container-startup.sh'),
    'utf8'
  )
  const normalize = (source) => source.replace(/\r\n/g, '\n').trimEnd()
  if (startup && normalize(startup) === normalize(deployedLauncher))
    return modernSwitch(modern.value)
  const current = modernSwitch(modern.value)
  if (current === legacySwitch(legacy.value, service)) return current
  throw new Error('Ambiguous startup configuration')
}

if (require.main === module) {
  try {
    console.log(
      readSportsSwitch(JSON.parse(readFileSync(0, 'utf8')), process.argv[2])
    )
  } catch {
    // Never include resource metadata or container env in deployment logs.
    console.error(
      'Cannot read the live sports switch. Set it explicitly to true or false.'
    )
    process.exitCode = 1
  }
}
module.exports = { readSportsSwitch }
