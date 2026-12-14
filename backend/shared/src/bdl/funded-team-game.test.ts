import { readFileSync } from 'fs'
import { join } from 'path'
import { createBdlClient } from '../balldontlie-client'
import { fetchFundedTeamGame } from './funded-team-game'

const path = join(
  __dirname,
  '../../test/fixtures/bdl/epl/matches__recorded-regulation.json'
)
const [goalless, draw] = (
  JSON.parse(readFileSync(path, 'utf8')) as { data: Record<string, unknown>[] }
).data
const original = {
  id: 3818207,
  competitionId: 'epl-2026-27',
  home: { id: 9, name: 'Everton' },
  away: { id: 14, name: 'Manchester United' },
}
const enabled = process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
beforeEach(() => {
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
})
afterEach(() => {
  if (enabled === undefined) delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
  else process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = enabled
})
function offline(rows: Record<string, unknown>[]) {
  const requests: URL[] = []
  const client = createBdlClient({
    role: 'recorder',
    key: 'offline',
    transport: async (input) => {
      requests.push(new URL(input))
      return new Response(
        JSON.stringify({ data: rows, meta: { next_cursor: null } })
      )
    },
  })
  return { client, requests }
}
it('follows the funded Everton match outside its original date and uses the official regulation draw', async () => {
  const { client, requests } = offline([
    { ...draw, date: '2027-07-01T18:00:00Z' },
  ])
  const game = await fetchFundedTeamGame(client, 'epl', original)
  expect(game).toMatchObject({
    id: original.id,
    home: original.home,
    away: original.away,
    homeScore: 2,
    awayScore: 2,
    status: 'final',
  })
  expect(requests).toHaveLength(1)
  expect(requests[0].pathname).toBe('/epl/v2/matches')
  expect(requests[0].searchParams.getAll('team_ids[]')).toEqual(['9'])
})
it('does not attribute an unrelated or substituted match to this market', async () => {
  const other = { ...goalless, home_team_id: 9 }
  for (const rows of [
    [other],
    [{ ...draw, away_team_id: 77 }],
    [draw, { ...draw, away_score: 0 }],
  ]) {
    expect(
      await fetchFundedTeamGame(offline(rows).client, 'epl', original)
    ).toBeNull()
  }
})
it('does not read a disabled feed or another competition', async () => {
  const { client, requests } = offline([draw])
  expect(
    await fetchFundedTeamGame(client, 'epl', {
      ...original,
      competitionId: 'laliga-2026-27',
    })
  ).toBeNull()
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
  expect(await fetchFundedTeamGame(client, 'epl', original)).toBeNull()
  expect(requests).toHaveLength(0)
})

it('recognizes an explicit withdrawal on the funded match while an absent match remains unobserved', async () => {
  const { client } = offline([{ ...draw, status_state: 'withdrawn' }])
  expect(await fetchFundedTeamGame(client, 'epl', original)).toMatchObject({
    id: original.id,
    status: 'canceled',
  })
  expect(
    await fetchFundedTeamGame(offline([]).client, 'epl', original)
  ).toBeNull()
})
