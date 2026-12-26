// The countdown on the leagues page and the season job must agree on when a
// season can end: the job picks a random moment in the 24 hours that follow.
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({}),
}))
jest.mock('shared/supabase/leagues', () => ({
  getEffectiveCurrentSeason: jest.fn(),
  getSeasonEndTimeRow: jest.fn(async () => null),
  insertSeasonEndTime: jest.fn(),
}))
jest.mock('shared/generate-leagues', () => ({
  generateNextSeason: jest.fn(),
  insertBots: jest.fn(),
}))
jest.mock('shared/payout-leagues', () => ({}))
jest.mock('shared/perps/season-profit', () => ({}))
jest.mock('scheduler/jobs/update-league', () => ({}))
jest.mock('scheduler/jobs/update-league-ranks', () => ({}))
jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
}))

import {
  getApproximateSeasonDates,
  getSeasonCountdownEnd,
} from 'common/leagues'
import {
  getEffectiveCurrentSeason,
  insertSeasonEndTime,
} from 'shared/supabase/leagues'
import { autoLeaguesCycle } from 'scheduler/jobs/auto-leagues-cycle'

afterEach(() => jest.restoreAllMocks())

const endTimeFromJob = async (season: number, random: number) => {
  jest.mocked(getEffectiveCurrentSeason).mockResolvedValue(season)
  jest.mocked(insertSeasonEndTime).mockClear()
  jest.spyOn(Math, 'random').mockReturnValue(random)
  await autoLeaguesCycle()
  return jest.mocked(insertSeasonEndTime).mock.calls[0][2]
}

it('the countdown ends where the job starts picking an end time', async () => {
  // In summer time and winter time. Season 42 ends on the day the clocks change.
  for (const season of [1, 41, 42, 43, 44, 46, 47]) {
    expect(await endTimeFromJob(season, 0)).toEqual(
      getSeasonCountdownEnd(season)
    )
    expect(await endTimeFromJob(season, 1)).toEqual(
      getApproximateSeasonDates(season).approxEnd
    )
  }
})
