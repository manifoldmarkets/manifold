import { maybePluralize, shortFormatNumber } from './util/format'

// The most trades the trade count reports (GET /v0/bets?count=true). Counting
// stops here, so a count at the cap means this many trades or more. Without
// it, one count read every row of the market: a minute and a timeout on a
// market with millions of bot limit orders.
export const BET_COUNT_CAP = 10_000

// NUMBER markets count bet groups from another endpoint, which has no cap.
export const isBetCountCapped = (outcomeType: string, totalBets: number) =>
  outcomeType !== 'NUMBER' && totalBets >= BET_COUNT_CAP

// "12 Trades"; "10k+ Trades" when the count stopped at the cap; "Trades" when
// the count could not be read.
export const getTradesTitle = (
  totalBets: number,
  count: { isCapped: boolean; isUnknown: boolean }
) => {
  if (count.isUnknown) return 'Trades'
  if (count.isCapped) return `${shortFormatNumber(BET_COUNT_CAP)}+ Trades`
  return (
    (totalBets > 0 ? `${shortFormatNumber(totalBets)} ` : '') +
    maybePluralize('Trade', totalBets)
  )
}
