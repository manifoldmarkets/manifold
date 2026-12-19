import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  loadAutoclaimCandidates,
  parseAutoclaimOptions,
} from './autoclaim-long-history-options'

// Exercise exclusive creation on disk without changing the Jest worker's cwd.
let mockDir: string
jest.mock('node:path', () => {
  const path = jest.requireActual<typeof import('node:path')>('node:path')
  return {
    ...path,
    resolve: (...parts: string[]) => path.resolve(mockDir, ...parts),
  }
})

describe('long-history autoclaim options', () => {
  it('defaults to a dry run and caps concurrency at 20', () => {
    expect(parseAutoclaimOptions([])).toEqual({ apply: false, concurrency: 8 })
    expect(
      parseAutoclaimOptions(['--apply', '--concurrency=21', '--limit=100'])
    ).toEqual({ apply: true, concurrency: 20, limit: 100 })
    expect(
      parseAutoclaimOptions(['--ids-file=first run=1.json', '--concurrency=4'])
    ).toEqual({ apply: false, concurrency: 4, idsFile: 'first run=1.json' })
  })

  it.each([
    [['--apply-now'], /Unknown options/],
    [['--limit=0'], /positive whole number/],
    [['--concurrency=0'], /positive whole number/],
    [['--ids-file='], /non-empty path/],
    [['--ids-file=a', '--ids-file=b'], /one non-empty path/],
    [['--ids-file=a', '--limit=10'], /Cannot combine --ids-file with --limit/],
  ] as const)('rejects %j', (args, message) => {
    expect(() => parseAutoclaimOptions([...args])).toThrow(message)
  })
})

describe('long-history autoclaim candidates', () => {
  const load = (
    args: string[],
    select = jest.fn(async () => [{ id: 'new' }])
  ) => loadAutoclaimCandidates(parseAutoclaimOptions(args), select)

  const saved = 'trophies-autoclaim-candidates.json'
  let idsFile: string
  const savedError = () =>
    `Found saved candidates. Once the first run finishes, retry with --apply --ids-file="${idsFile}".`

  beforeEach(async () => {
    mockDir = await fs.mkdtemp(join(tmpdir(), 'trophies-autoclaim-'))
    idsFile = join(mockDir, saved)
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    for (const file of await fs.readdir(mockDir))
      await fs.unlink(join(mockDir, file))
    await fs.rmdir(mockDir)
  })

  it('refuses a plain apply before selection when the saved file exists', async () => {
    await fs.writeFile(idsFile, '["old"]')
    const select = jest.fn()
    await expect(load(['--apply'], select)).rejects.toThrow(savedError())
    expect(select).not.toHaveBeenCalled()
    expect(await fs.readFile(idsFile, 'utf8')).toBe('["old"]')
  })

  it('processes nothing if another apply saves its file during selection', async () => {
    const select = jest.fn(async () => {
      await fs.writeFile(idsFile, '["old"]', { flag: 'wx' })
      return [{ id: 'new' }]
    })
    const processAccount = jest.fn()
    const apply = async () => {
      const { ids } = await load(['--apply'], select)
      ids.forEach(processAccount)
    }
    await expect(apply()).rejects.toThrow(savedError())
    expect(select).toHaveBeenCalledTimes(1)
    expect(processAccount).not.toHaveBeenCalled()
    expect(await fs.readFile(idsFile, 'utf8')).toBe('["old"]')
  })

  it('allows a dry run without changing the saved file', async () => {
    await fs.writeFile(idsFile, '["old"]')
    expect((await load([])).ids).toEqual(['new'])
    expect(await fs.readFile(idsFile, 'utf8')).toBe('["old"]')
  })

  it('allows an explicit retry with the fixed file', async () => {
    await fs.writeFile(idsFile, '["old"]')
    const select = jest.fn()
    const result = await load(['--apply', `--ids-file=${saved}`], select)
    expect(result).toEqual({ ids: ['old'], idsFile })
    expect(select).not.toHaveBeenCalled()
  })

  it('allows a plain apply with unrelated JSON files', async () => {
    await fs.writeFile(
      join(mockDir, 'trophies-autoclaim-candidates-old.json'),
      '[]'
    )
    expect((await load(['--apply'])).ids).toEqual(['new'])
    expect(await fs.readFile(idsFile, 'utf8')).toBe('["new"]')
  })

  it('selects once and saves the exact list before returning it for apply', async () => {
    const write = jest.spyOn(fs, 'writeFile')
    const select = jest.fn(async () => [{ id: 'old' }, { id: 'bot' }])
    const result = await load(['--apply', '--limit=2'], select)
    expect(select).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith(2)
    expect(result).toEqual({ ids: ['old', 'bot'], idsFile })
    expect(write).toHaveBeenCalledWith(idsFile, JSON.stringify(result.ids), {
      flag: 'wx',
      mode: 0o600,
    })
    expect(await fs.readFile(idsFile, 'utf8')).toBe(JSON.stringify(result.ids))
  })

  it('stops before processing if the list cannot be saved', async () => {
    jest.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk full'))
    await expect(load(['--apply'])).rejects.toThrow('disk full')
  })

  it('selects without saving on a dry run', async () => {
    expect((await load([])).ids).toEqual(['new'])
    expect(await fs.readdir(mockDir)).toEqual([])
  })

  it.each([false, true])(
    'uses only the saved IDs even if another account now qualifies (apply=%s)',
    async (apply) => {
      const select = jest.fn(async () => [{ id: 'old' }, { id: 'new' }])
      const retry = join(mockDir, 'first run=1.json')
      await fs.writeFile(retry, '["old"]')
      await fs.writeFile(idsFile, '["other"]')
      const args = apply ? ['--apply'] : []
      const result = await load([...args, `--ids-file=${retry}`], select)
      expect(result).toEqual({ ids: ['old'], idsFile: retry })
      expect(select).not.toHaveBeenCalled()
      expect(await fs.readFile(idsFile, 'utf8')).toBe('["other"]')
    }
  )

  it.each(['{', '{}', '[null]', '[1]', '["ok",""]', '["  "]'])(
    'refuses malformed candidate data %s',
    async (contents) => {
      await fs.writeFile(join(mockDir, 'bad.json'), contents)
      await expect(load(['--apply', '--ids-file=bad.json'])).rejects.toThrow(
        /--ids-file .*bad\.json/
      )
    }
  )

  it('reports an unreadable file without falling back to selection', async () => {
    const select = jest.fn()
    await expect(
      load(['--apply', '--ids-file=missing.json'], select)
    ).rejects.toThrow(/--ids-file .*missing\.json.*ENOENT/)
    expect(select).not.toHaveBeenCalled()
  })
})
