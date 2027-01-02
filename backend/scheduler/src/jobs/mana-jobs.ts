// The main scheduler's jobs that move mana, each with why. A crash can stop
// one part-way (a query timeout after it paid one recipient leaves the rest
// unpaid), or leave mana where it shouldn't be until someone looks, so its
// first crash is an ERROR (an email), whatever the error, even a transient
// infra one. Every other job warns first and is an ERROR only if its next
// run crashes too (see ./helpers.ts). Add a job here when it pays, charges,
// refunds, funds or moves liquidity.
// Not here, on purpose (checked against ./index.ts, 6 Dec 2026):
//   - loans and quest rewards: paid by the API (request-loan, claim-free-loan,
//     repay-loan, complete-quest), not by a job; reset-quests-stats and
//     reset-betting-streaks only clear counters;
//   - update-league computes standings (auto-leagues-cycle pays them);
//   - poll-poll-resolutions closes polls, which hold no mana;
//   - check-subscription-expiry only warns (process-membership-renewals
//     charges), and expire-personalized-mana-offers only flips offer rows;
//   - expire-limit-orders cancels orders, which hold no mana;
//   - recover-crypto-orders pays buyers, each in one transaction, and checks
//     every order again 10 minutes later, so one brief provider outage leaves
//     nothing part-way;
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
  'sports-live':
    'settles football-data markets from in-play finals and pays them out',
  'onboarding-notification':
    'pays the next-day signup bonuses with their notifications',
  'autoban-users':
    'super-bans spam accounts, which can refund or reverse their trades',
  'sports-create-markets':
    'creates football-data markets, debiting their antes from the house',
  'sports-bdl-create':
    'creates BALLDONTLIE markets, debiting their antes from the house',
  'sports-bdl-esports-create':
    'creates esports markets, debiting their antes from the house',
  'sports-odds-create':
    'creates Odds API markets, debiting their antes from the house',
  'sports-odds-create-midday':
    'creates Odds API markets, debiting their antes from the house',
  'sports-f1-create': 'creates F1 markets, debiting their antes from the house',
}

export const isMainManaJob = (name: string) =>
  Object.keys(MAIN_MANA_JOBS).includes(name)

// The perps scheduler's, on the same terms. Every other PERP job publishes
// oracle prices, and moves mana only by the liquidations and ADL a price
// triggers, in the same transaction as the price write: a crash rolls both
// back and the next run applies the price again (the 2s tick in 2 seconds;
// the slower publishers have their own stale-feed alerts). Their first crash
// is still an ERROR unless it is a transient infra error (./index.ts).
export const PERP_MANA_JOBS: { [name: string]: string } = {
  'update-perps':
    'charges and pays hourly funding, market by market; a crash leaves the rest unfunded until the next run, an hour later',
}

export const isManaJob = (name: string) =>
  isMainManaJob(name) || Object.keys(PERP_MANA_JOBS).includes(name)
