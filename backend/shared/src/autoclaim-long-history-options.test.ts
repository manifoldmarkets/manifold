import { readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

import {
  loadAutoclaimCandidates,
  parseAutoclaimOptions,
} from './autoclaim-long-history-options'

jest.mock('node:fs/promises', () => ({
  readdir: jest.fn(),
  readFile: jest.fn(),
  writeFile: jest.fn(),
}))

const listFiles = jest.mocked<(path: string) => Promise<string[]>>(readdir)

beforeEach(() => {
  jest.resetAllMocks()
  listFiles.mockResolvedValue([])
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

  const saved = 'trophies-autoclaim-candidates-first.json'
  const second = 'trophies-autoclaim-candidates-second.json'

  it.each([{ files: [saved] }, { files: [saved, second] }])(
    'refuses a plain apply before selection when $files exist',
    async ({ files }) => {
      listFiles.mockResolvedValueOnce(['other.json', ...files])
      const select = jest.fn(async () => [{ id: 'new' }])
      await expect(load(['--apply'], select)).rejects.toThrow(
        `${files.join(', ')}. Retry with --apply --ids-file="<path>" or move`
      )
      expect(readdir).toHaveBeenCalledWith(resolve('.'))
      expect(select).not.toHaveBeenCalled()
      expect(writeFile).not.toHaveBeenCalled()
    }
  )

  it('allows a dry run with saved candidates in the working directory', async () => {
    listFiles.mockResolvedValueOnce([saved])
    expect((await load([])).ids).toEqual(['new'])
    expect(readdir).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('allows apply with an explicit candidates file in the working directory', async () => {
    listFiles.mockResolvedValueOnce([saved])
    jest.mocked(readFile).mockResolvedValueOnce('["old"]')
    const select = jest.fn()
    const result = await load(['--apply', `--ids-file=${saved}`], select)
    expect(result).toEqual({ ids: ['old'], idsFile: resolve(saved) })
    expect(readdir).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('allows a plain apply with unrelated JSON files', async () => {
    listFiles.mockResolvedValueOnce(['other.json', saved + '.bak'])
    expect((await load(['--apply'])).ids).toEqual(['new'])
    expect(writeFile).toHaveBeenCalledTimes(1)
  })

  it('selects once and saves the exact list before returning it for apply', async () => {
    const select = jest.fn(async () => [{ id: 'old' }, { id: 'bot' }])
    const { ids, idsFile } = await load(['--apply', '--limit=2'], select)
    expect(select).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith(2)
    expect(ids).toEqual(['old', 'bot'])
    expect(dirname(idsFile!)).toBe(process.cwd())
    expect(basename(idsFile!)).toMatch(
      /^trophies-autoclaim-candidates-[\dT.-]+Z\.json$/
    )
    expect(writeFile).toHaveBeenCalledWith(
      idsFile,
      JSON.stringify(ids),
      expect.objectContaining({ flag: 'wx' })
    )
  })

  it('stops before processing if the list cannot be saved', async () => {
    jest.mocked(writeFile).mockRejectedValueOnce(new Error('disk full'))
    await expect(load(['--apply'])).rejects.toThrow('disk full')
  })

  it('selects without saving on a dry run', async () => {
    expect((await load([])).ids).toEqual(['new'])
    expect(writeFile).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'uses only the saved IDs even if another account now qualifies (apply=%s)',
    async (apply) => {
      const select = jest.fn(async () => [{ id: 'old' }, { id: 'new' }])
      jest.mocked(readFile).mockResolvedValueOnce('["old"]')
      const args = apply ? ['--apply'] : []
      const result = await load([...args, '--ids-file=first.json'], select)
      expect(readFile).toHaveBeenCalledWith(resolve('first.json'), 'utf8')
      expect(result.ids).toEqual(['old'])
      expect(select).not.toHaveBeenCalled()
      expect(writeFile).not.toHaveBeenCalled()
    }
  )

  it.each(['{', '{}', '[null]', '[1]', '["ok",""]', '["  "]'])(
    'refuses malformed candidate data %s',
    async (contents) => {
      jest.mocked(readFile).mockResolvedValueOnce(contents)
      await expect(load(['--apply', '--ids-file=bad.json'])).rejects.toThrow(
        /--ids-file .*bad\.json/
      )
    }
  )

  it('reports an unreadable file without falling back to selection', async () => {
    const select = jest.fn()
    jest.mocked(readFile).mockRejectedValueOnce(new Error('access denied'))
    await expect(
      load(['--apply', '--ids-file=missing.json'], select)
    ).rejects.toThrow(/--ids-file .*missing\.json.*access denied/)
    expect(select).not.toHaveBeenCalled()
  })
})
