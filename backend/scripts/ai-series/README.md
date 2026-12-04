# AI series markets

The markets behind the "What changes, and when?" chart on [/ai](https://manifold.markets/ai).

## What gets created

Seven markets, one per line of the chart. Each is a **set**: nine yes/no answers, one per year (2027, 2028, 2029, 2030, 2032, 2035, 2040, 2045, 2050). An answer resolves YES if the thing has happened by the end of that year.

The page reads an answer's price as the line's height at that year. So the chart is the prices, and a bet on an answer moves one point of one line.

| Line | Question | Counts as happened when |
| --- | --- | --- |
| Encryption breaks | Will RSA-2048 be factored by the end of...? | The factors of RSA-2048 are published |
| Work dries up | Will US unemployment average 10% or more over a year by the end of...? | A calendar year averages 10% or more (BLS) |
| The economy takes off | Will the US economy grow 10% or more in a single year by the end of...? | Real GDP grows 10% or more in a calendar year (BEA) |
| College empties out | Will US undergraduate enrollment fall below 8 million by the end of...? | A fall term has fewer than 8 million undergraduates (National Student Clearinghouse) |
| Smoking stops mattering | Will the US lung cancer death rate fall below 5 per 100,000 by the end of...? | The age-adjusted rate for a year is below 5 (CDC and NCI) |
| Carbon starts falling | Will CO2 in the air fall from one year to the next by the end of...? | Mauna Loa's yearly average is lower than the year before's (NOAA) |
| Hunger halves | Will world hunger fall below 4% of people by the end of...? | Fewer than 4% of people are undernourished in a year (UN food security report) |

The eighth line, "AGI arrives", uses a market that already exists.

Questions, rules, opening odds and topics are in [markets.ts](markets.ts). The years and the ids are in `common/src/ai-hub.ts` (`AI_SERIES_YEARS`, `AI_SERIES_MARKET_IDS`), because the page reads them too.

## Before creating

1. Read the dry run (below) and edit `markets.ts` until the wording is right. A question can't be reworded safely once people have traded on it.
2. The opening odds are starting guesses. Change them if they look wrong: the first traders are paid out of the market's liquidity for correcting them.
3. Pick the account. The page only reads this series from the accounts in `AI_SERIES_CREATOR_IDS` (ManifoldAI and ManifoldMarkets on the live site). A market made by any other account will not draw a line.
4. Pick the liquidity. `--liquidity-tier 1000` (the default) costs M1,000 a market, M7,000 in all. `--liquidity-tier 10000` costs M70,000.

## Running it

From `backend/scripts`:

```powershell
# Dry run: prints every market in full. Reads and writes nothing on the site.
npx ts-node --transpile-only ai-series/create-ai-series.ts

# Read-only check against the site: are the ids free, do the topics exist?
npx ts-node --transpile-only ai-series/create-ai-series.ts --online --env prod

# Create. The key is read from the environment and never printed.
$env:MANIFOLD_API_KEY = '<the creating account''s API key>'
npx ts-node --transpile-only ai-series/create-ai-series.ts --apply `
  --env prod --creator-username ManifoldAI --max-mana 7000
Remove-Item Env:MANIFOLD_API_KEY
```

Other options: `--only <regex on the key>` (for example `--only "^encryption$"` to create one first), `--pace-ms <ms>`.

## What `--apply` does, in order

For each market:

1. Looks under the market's id. If a matching market is already there it is left alone (and made public if it was not yet).
2. Creates the market **unlisted**.
3. Reads it back and checks the question, the description (the rules, word for word), the answers, the opening prices, the close time and the creator against `markets.ts`.
4. Makes it public.

If a check fails it stops there: the market stays unlisted, nothing after it is created, and the message says what did not match. Running it again never creates a market twice, because the id is the create request's key.

The same checks run on a market that is already there, apart from the opening prices. So if a run stops after creating a market unlisted and the rules in `markets.ts` are then changed, the next run stops at that market: its description is no longer the one in the list. Make the two say the same thing (edit the description on the site, or the list) and run again. The same happens if a description is edited on the site and the list is not.

It refuses to start if the key's account is not `--creator-username`, if that account is not one the page reads, or if the run would cost more than `--max-mana` or more than the account holds.

## After creating

A line appears on /ai once its market has 15 traders, a few minutes after the fifteenth. Until then two older markets stand in. One asks when a quantum computer factors RSA-2048 and draws "Encryption breaks". The other asks when the median software engineer becomes unemployable, which is narrower than "Work dries up", so its line is named "Software jobs dry up" until the series' own market takes over.

Each answer needs resolving by hand when its year's figure comes out. Three have a figure that is not the first one published: GDP resolves on the figure as it stands at the end of March of the year after, never on an earlier estimate, college enrollment resolves on the final fall count, never the preliminary one, and the lung cancer rate resolves on final death data, never provisional. If the thing happens early, resolve that year's answer and every later one YES.

## Tests

From the repo root:

```bash
TS_NODE_PROJECT=backend/scripts/tsconfig.json TS_NODE_TRANSPILE_ONLY=1 \
node --no-experimental-strip-types -r ts-node/register -r tsconfig-paths/register \
  --test backend/scripts/ai-series/markets.test.ts
```

They check every payload against the create endpoint's own schema, that the page reads a market created from this list as the odds it was opened at, and that a description comes back from the site's own text conversion as the one the script expects. `npx tsc --noEmit -p backend/scripts` typechecks the scripts (CI doesn't).

`--apply` has not been run anywhere: there was no API key to test it with. The first real run should be `--only "^encryption$"` on dev or prod, then a look at the market before the rest.
