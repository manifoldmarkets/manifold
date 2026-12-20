import { lstatSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

export function parseAutoclaimOptions(args: string[]) {
  const unknown = args.filter(
    (arg) =>
      arg !== '--apply' &&
      !arg.startsWith('--ids-file=') &&
      !/^--(concurrency|limit)=\d+$/.test(arg)
  )
  if (unknown.length)
    throw new Error(
      `Unknown options ${unknown.join(
        ' '
      )}. Use --apply, --concurrency=N and either --limit=N or --ids-file=<path>.`
    )
  const option = (name: string) => {
    const arg = args.find((arg) => arg.startsWith(`--${name}=`))
    if (!arg) return undefined
    const n = Number(arg.split('=')[1])
    if (!Number.isSafeInteger(n) || n < 1)
      throw new Error(`--${name} takes a positive whole number.`)
    return n
  }
  const apply = args.includes('--apply')
  const concurrency = Math.min(option('concurrency') ?? 8, 20)
  const limit = option('limit')
  const files = args.filter((arg) => arg.startsWith('--ids-file='))
  const idsFile = files.length
    ? files[0].slice('--ids-file='.length)
    : undefined
  if (files.length > 1 || (idsFile !== undefined && !idsFile.trim()))
    throw new Error('Supply one non-empty path with --ids-file=<path>.')
  if (idsFile && limit !== undefined)
    throw new Error('Cannot combine --ids-file with --limit.')
  return { apply, concurrency, limit, idsFile }
}

async function readCandidateIds(path: string): Promise<string[]> {
  let ids: unknown
  try {
    ids = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new Error(
      `Cannot read --ids-file "${path}" as JSON. ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
  if (
    !Array.isArray(ids) ||
    !ids.every((id) => typeof id === 'string' && id.length && id === id.trim())
  )
    throw new Error(
      `Invalid --ids-file "${path}". Expected a JSON array of non-empty user ID strings.`
    )
  return ids
}

// Freeze the list before the first worker starts. A fresh selection on retry
// could take prizes from accounts that crossed 500 since the first run.
export async function loadAutoclaimCandidates(
  options: ReturnType<typeof parseAutoclaimOptions>,
  select: (limit?: number) => Promise<{ id: string }[]>
) {
  if (options.idsFile) {
    const idsFile = resolve(options.idsFile)
    return { ids: await readCandidateIds(idsFile), idsFile }
  }

  const idsFile = resolve('trophies-autoclaim-candidates.json')
  const savedCandidatesError = () =>
    new Error(
      `Found saved candidates. Once the first run finishes, retry with --apply --ids-file="${idsFile}".`
    )
  if (options.apply && lstatSync(idsFile, { throwIfNoEntry: false }))
    throw savedCandidatesError()

  const ids = (await select(options.limit)).map(({ id }) => id)
  if (!options.apply) return { ids, idsFile: undefined }

  // Another apply may have saved its list while we were selecting.
  try {
    await writeFile(idsFile, JSON.stringify(ids), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'EEXIST'
    )
      throw savedCandidatesError()
    throw error
  }
  return { ids, idsFile }
}
