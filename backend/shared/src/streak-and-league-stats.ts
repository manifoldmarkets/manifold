import { getLeagueLevel } from 'common/trophies'

// One row even for an account missing from the launch copy. Read only this
// user's league seasons, streak bonuses (txns_category_to_id) and user row.
export const STREAK_AND_LEAGUE_STATS_QUERY = `
  select
    count(*) filter (where l.division >= 2) as seasons_silver_or_higher,
    count(*) filter (where l.division >= 3) as seasons_gold_or_higher,
    count(*) filter (where l.division >= 4) as seasons_platinum_or_higher,
    count(*) filter (where l.division >= 5) as seasons_diamond_or_higher,
    count(*) filter (where l.division = 6) as seasons_masters,
    max(l.mana_earned) as largest_league_season_earnings,
    -- Best Season counts only finished seasons. Filter out NaN and infinities
    -- before max, then round down to whole mana as in update-trophy-ranks.
    floor(coalesce(max(l.mana_earned) filter (
      where e.status = 'complete'
        and l.mana_earned > '-Infinity'::numeric and l.mana_earned < 'Infinity'::numeric
    ), 0)) as best_season_earnings,
    -- Accounts ineligible for bonuses can still have an ended or current streak.
    greatest(
      coalesce((
        select max((tx.data->'data'->>'currentBettingStreak')::int)
        from txns tx
        where tx.to_id = $[userId] and tx.category = 'BETTING_STREAK_BONUS'
      ), 0),
      coalesce((
        select greatest(
          coalesce((u.data->>'longestBettingStreak')::int, 0),
          coalesce((u.data->>'currentBettingStreak')::int, 0)
        )
        from users u where u.id = $[userId]
      ), 0)
    ) as longest_betting_streak
  from leagues l
  left join leagues_season_end_times e on e.season = l.season
  where l.user_id = $[userId]`

export type StreakAndLeagueStatsRow = {
  seasons_silver_or_higher: number
  seasons_gold_or_higher: number
  seasons_platinum_or_higher: number
  seasons_diamond_or_higher: number
  seasons_masters: number
  largest_league_season_earnings: number | null
  best_season_earnings: number
  longest_betting_streak: number
}

export function getStreakAndLeagueStats(row: StreakAndLeagueStatsRow | null) {
  const seasons = {
    seasonsSilverOrHigher: Number(row?.seasons_silver_or_higher ?? 0),
    seasonsGoldOrHigher: Number(row?.seasons_gold_or_higher ?? 0),
    seasonsPlatinumOrHigher: Number(row?.seasons_platinum_or_higher ?? 0),
    seasonsDiamondOrHigher: Number(row?.seasons_diamond_or_higher ?? 0),
    seasonsMasters: Number(row?.seasons_masters ?? 0),
  }
  return {
    ...seasons,
    leagueLevel: getLeagueLevel(seasons),
    largestLeagueSeasonEarnings: Number(
      row?.largest_league_season_earnings ?? 0
    ),
    bestSeasonEarnings: Number(row?.best_season_earnings ?? 0),
    longestBettingStreak: Number(row?.longest_betting_streak ?? 0),
  }
}
