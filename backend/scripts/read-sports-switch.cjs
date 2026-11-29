// gcloud emits JSON. Legacy Compute Engine container declarations contain YAML.
const { readFileSync } = require('node:fs')
const { parse } = require('yaml')

const flag = 'NEXT_PUBLIC_SPORTS_BDL_ENABLED'

function readSportsSwitch(resource, service) {
  if (!resource || typeof resource !== 'object' || !resource.name) {
    throw new Error('Missing resource')
  }
  const items = (resource.properties ?? resource).metadata?.items ?? []
  const modern = items.find((item) => item.key === 'container-env')
  let values
  if (modern) {
    values = modern.value
      .split(/\r?\n/)
      .filter((line) => line.startsWith(flag + '='))
      .map((line) => line.slice(flag.length + 1))
  } else {
    const legacy = items.find(
      (item) => item.key === 'gce-container-declaration'
    )
    if (!legacy) return 'false'
    const containers = parse(legacy.value)?.spec?.containers
    if (!Array.isArray(containers))
      throw new Error('Invalid container declaration')
    const container =
      containers.find((item) => item.name === service) ??
      (containers.length === 1 ? containers[0] : undefined)
    if (!container) throw new Error('Ambiguous container')
    values = (container.env ?? [])
      .filter((item) => item.name === flag)
      .map((item) => String(item.value))
  }
  if (!values.length) return 'false'
  if (values.length === 1 && ['true', 'false'].includes(values[0]))
    return values[0]
  throw new Error('Invalid sports switch')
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
