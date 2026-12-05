import { API } from '../api/schema'
import {
  BdlCreationResult,
  BdlCreationRow,
  creatableKeys,
  createNowRequest,
  creationPreviewRequest,
  selectedCreationRequest,
  summarizeCreation,
} from './major-creation-selection'
const key = 'bdl:nba:7'
const second = 'bdl:nba:8'
const game: BdlCreationRow = {
  league: 'nba',
  eventId: key,
  question: 'A at B',
  status: 'dry-run',
  reason: null,
  startTime: 1_800_000_000_000,
  ante: 140,
}
const preview = (log: BdlCreationRow[]): BdlCreationResult => ({
  league: 'nba',
  created: 0,
  wouldCreate: log.filter((r) => r.status === 'dry-run').length,
  skipped: 0,
  errors: 0,
  log,
})
it('previews and creates now by league alone, for every automatic league', () => {
  expect(creationPreviewRequest('nba')).toEqual({ league: 'nba', dryRun: true })
  expect(creationPreviewRequest('cs')).toEqual({ league: 'cs', dryRun: true })
  expect(createNowRequest('pga')).toEqual({ league: 'pga', dryRun: false })
})
it('submits only ticked games the preview would create, once each, at no more than their previewed ante', () => {
  const skipped = { ...game, eventId: second, status: 'skipped' as const }
  const result = preview([game, skipped])
  expect(creatableKeys(result)).toEqual([key])
  expect(selectedCreationRequest(result, [])).toBeUndefined()
  expect(selectedCreationRequest(result, [second])).toBeUndefined()
  expect(selectedCreationRequest(result, [key, key])).toEqual({
    league: 'nba',
    dryRun: false,
    keys: [key],
    maxAnte: 140,
  })
})
it('lets a game held only by a cap be ticked instead, with its own ante as the ceiling', () => {
  const capped: BdlCreationRow = {
    ...game,
    eventId: second,
    status: 'skipped',
    reason: 'league-daily-cap',
    capped: true,
    ante: 160,
  }
  const result = preview([game, capped])
  expect(creatableKeys(result)).toEqual([key, second])
  expect(selectedCreationRequest(result, [second])).toEqual({
    league: 'nba',
    dryRun: false,
    keys: [second],
    maxAnte: 160,
  })
  // Mixed antes mean the ante changed mid-preview: bind to the lowest, so no
  // game funds above the ante its own row showed.
  expect(selectedCreationRequest(result, [key, second])?.maxAnte).toBe(140)
  // Without a whole positive ante nothing can be bound, so nothing is offered.
  for (const ante of [undefined, NaN, 0, 1.5])
    expect(creatableKeys(preview([{ ...game, ante }]))).toEqual([])
  expect(creatableKeys(preview([{ ...capped, capped: undefined }]))).toEqual([])
})
it('needs a ceiling exactly when creating selected games', () => {
  const schema = API['admin-sports-create-bdl-markets'].props
  const selected = { league: 'nba', dryRun: false, keys: [key] }
  expect(schema.safeParse(selected).success).toBe(false)
  expect(schema.safeParse({ ...selected, maxAnte: 140 }).success).toBe(true)
  for (const maxAnte of [0, 1.5, 10_001])
    expect(schema.safeParse({ ...selected, maxAnte }).success).toBe(false)
  for (const other of [
    { league: 'nba', dryRun: true, maxAnte: 140 },
    { league: 'nba', dryRun: false, maxAnte: 140 },
  ])
    expect(schema.safeParse(other).success).toBe(false)
})
it('refuses a game listed twice, from another league, or more than 200 games', () => {
  expect(creatableKeys(preview([game, { ...game, ante: 150 }]))).toEqual([])
  const other = { ...game, league: 'nhl' as const, eventId: 'bdl:nhl:7' }
  expect(selectedCreationRequest(preview([other]), [other.eventId])).toBe(
    undefined
  )
  const many = Array.from({ length: 201 }, (_, i) => ({
    ...game,
    eventId: 'bdl:nba:' + (i + 1),
  }))
  const all = many.map((row) => row.eventId)
  expect(selectedCreationRequest(preview(many), all)).toBeUndefined()
  expect(
    selectedCreationRequest(preview(many), all.slice(0, 200))?.keys
  ).toHaveLength(200)
})
it.each([['bdl:nba:7:total'], ['bdl:mlb:7'], ['bdl:nba:07'], ['bad']])(
  'rejects an invalid selected ID %s',
  (bad) => {
    const result = preview([{ ...game, eventId: bad }])
    expect(selectedCreationRequest(result, [bad])).toBeUndefined()
  }
)
it('sums the markets, antes and date range, ignoring skipped rows and invalid antes', () => {
  const later = { ...game, eventId: second, startTime: 1_800_100_000_000 }
  expect(
    summarizeCreation([
      game,
      later,
      { ...game, eventId: 'bdl:nba:9', status: 'skipped', ante: 100 },
      { ...game, eventId: 'bdl:nba:10', ante: NaN, startTime: undefined },
      { ...game, eventId: null, status: 'error', ante: undefined },
    ])
  ).toEqual({
    markets: 3,
    totalAnte: 280,
    unpriced: 1,
    firstStart: game.startTime,
    lastStart: later.startTime,
    skipped: 1,
    errors: 1,
  })
  expect(summarizeCreation([])).toEqual({
    markets: 0,
    totalAnte: 0,
    unpriced: 0,
    firstStart: undefined,
    lastStart: undefined,
    skipped: 0,
    errors: 0,
  })
})
