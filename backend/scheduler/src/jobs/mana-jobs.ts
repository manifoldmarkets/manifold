// The main scheduler's jobs that move mana, each with why. A crash can stop
// one part-way, or leave mana where it shouldn't be until someone looks, so
// its first crash is an ERROR (an email), as a PERP job's is. Every other
// job warns first and is an ERROR only if its next run crashes too (see
// ./helpers.ts). Add a job here when it pays, charges or moves liquidity.
// Not here, on purpose:
//   - loans and quest rewards: paid by the API (request-loan, claim-free-loan,
//     repay-loan, complete-quest), not by a job; reset-quests-stats and
//     reset-betting-streaks only clear counters;
//   - market creation (sports-*-create): a crash leaves a market unmade,
//     not mana lost;
//   - expire-limit-orders: every minute, so a second crash is a minute away;
//   - prize drawings: switched off (commented out in ./index.ts).
export const MAIN_MANA_JOBS: { [name: string]: string } = {
  'auto-award-bounty':
    "pays bounties out of markets' bounty pools, one recipient at a time",
  'auto-leagues-cycle': 'pays the end-of-season league bonuses',
  'drizzle-liquidity': "moves markets' subsidy pools into their liquidity",
  'process-membership-renewals': 'charges members for their renewals',
  'sports-resolve': 'resolves football-data markets and pays them out',
  'sports-odds-resolve':
    'resolves Odds API and BALLDONTLIE markets and pays them out',
  'sports-f1-resolve': 'resolves F1 markets and pays them out',
  'sports-kickoff-liquidity':
    "withdraws the house's liquidity at kickoff; a run that fails leaves it in play",
}

export const isMainManaJob = (name: string) =>
  Object.keys(MAIN_MANA_JOBS).includes(name)
