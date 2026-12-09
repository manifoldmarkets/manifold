import { refreshScheduledEntrantResults } from './scheduled-entrant-results'
import { entrantClient } from './entrant-readers'
import { pollFundedEntrants } from './entrant-result-watch'
import { readEsportsResults } from './esports-winners'
import type { EntrantLeague } from './entrant-markets'
jest.mock('../supabase/init', () => ({
  createSupabaseDirectClient: () => ({}),
}))
jest.mock('../utils', () => ({ log: { error: jest.fn() } }))
jest.mock('./entrant-result-watch', () => ({ pollFundedEntrants: jest.fn() }))
jest.mock('./esports-winners', () => ({
  readEsportsResults: jest.fn(async () => new Map()),
}))
jest.mock('./entrant-readers', () => ({
  entrantClient: jest.fn(() => ({})),
  participantLeagues: ['atp', 'pga', 'mma'],
  ENTRANT_READERS: {
    atp: { results: jest.fn() },
    pga: { results: jest.fn() },
    mma: { results: jest.fn() },
  },
}))
it('dispatches all four esports watches with funded matches even when creation is stopped', async () => {
  const original = process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED,
    fixture = process.env.BDL_FIXTURE_DIR
  try {
    process.env.BDL_FIXTURE_DIR = 'local-test'
    process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
    refreshScheduledEntrantResults()
    expect(pollFundedEntrants).not.toHaveBeenCalled()
    process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
    const called: EntrantLeague[] = []
    jest
      .mocked(pollFundedEntrants)
      .mockImplementation(async (_pg, league, reader) => {
        called.push(league)
        await reader([
          {
            eventId: 'bdl:' + league + ':1',
            entrantIds: [5, 6],
            parentId: 7,
            season: 2026,
          },
        ])
        return ''
      })
    refreshScheduledEntrantResults()
    await new Promise<void>((r) => setImmediate(r))
    expect(called.sort()).toEqual([
      'atp',
      'cs',
      'dota',
      'lol',
      'mma',
      'pga',
      'valorant',
    ])
    expect(
      jest
        .mocked(readEsportsResults)
        .mock.calls.map((c) => c[1])
        .sort()
    ).toEqual(['cs', 'dota', 'lol', 'valorant'])
    for (const [key, active] of jest.mocked(entrantClient).mock.calls) {
      expect(called).toContain(key)
      await expect(active()).resolves.toBe(true)
      process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
      await expect(active()).resolves.toBe(false)
      process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
    }
  } finally {
    if (original === undefined)
      delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
    else process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = original
    if (fixture === undefined) delete process.env.BDL_FIXTURE_DIR
    else process.env.BDL_FIXTURE_DIR = fixture
  }
})
