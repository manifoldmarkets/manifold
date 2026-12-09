# AI page markets

The markets the AI page ([/ai](https://manifold.markets/ai)) is built on that did not exist before it. There are two lists, and one script creates either:

| List     | Part of the page                | Markets | Cost at the default liquidity |
| -------- | ------------------------------- | ------- | ----------------------------- |
| `series` | "What changes, and when?" chart | 7       | M7,000                        |
| `board`  | "AI's to-do list"               | 3       | M3,000                        |

Everything below up to "The to-do list's sets" is about the series. The sets work the same way, and their section says what differs.

## What gets created

Seven markets, one per line of the chart. Each is a **set**: nine yes/no answers, one per year (2027, 2028, 2029, 2030, 2032, 2035, 2040, 2045, 2050). An answer resolves YES if the thing has happened by the end of that year.

The page reads an answer's price as the line's height at that year. So the chart is the prices, and a bet on an answer moves one point of one line.

| Line                    | Question                                                                      | Counts as happened when                                                              |
| ----------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Encryption breaks       | Will RSA-2048 be factored by the end of...?                                   | The factors of RSA-2048 are published                                                |
| Work dries up           | Will US unemployment average 10% or more over a year by the end of...?        | A calendar year averages 10% or more (BLS)                                           |
| The economy takes off   | Will the US economy grow 10% or more in a single year by the end of...?       | Real GDP grows 10% or more in a calendar year (BEA)                                  |
| College empties out     | Will US undergraduate enrollment fall below 8 million by the end of...?       | A fall term has fewer than 8 million undergraduates (National Student Clearinghouse) |
| Smoking stops mattering | Will the US lung cancer death rate fall below 5 per 100,000 by the end of...? | The age-adjusted rate for a year is below 5 (CDC and NCI)                            |
| Carbon starts falling   | Will CO2 in the air fall from one year to the next by the end of...?          | Mauna Loa's yearly average is lower than the year before's (NOAA)                    |
| Hunger halves           | Will world hunger fall below 4% of people by the end of...?                   | Fewer than 4% of people are undernourished in a year (UN food security report)       |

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

**Make the key just before the run.** ManifoldAI and ManifoldMarkets are admin accounts, and the site refuses API keys from admins. It makes one exception for a short list of house accounts that these two are on (`HOUSE_API_KEY_ACCOUNT_IDS`): their keys work for 24 hours after they are made. So sign in as the account, open Account Settings on its profile, and press Create key (or New key, which replaces the old one). The site shows a key once: copy it then. If a run stops with "House account API keys work for 24 hours", make a new key and run again. Nothing is created twice. Run again as the same account: with a key, only the account that created a market can make it public.

## What `--apply` does, in order

For each market:

1. Looks under the market's id. A market already there is checked and left alone, or made public if an earlier run left it unlisted (see below).
2. Creates the market **unlisted**.
3. Reads it back and checks the question, the description (the rules, word for word), the answers, the opening prices, the close time and the creator against `markets.ts`.
4. Makes it public.

If a check fails it stops there: the market stays unlisted, nothing after it is created, and the message says what did not match. Running it again never creates a market twice, because the id is the create request's key.

A market that is already there is first asked whether it is public or unlisted (`get-contract`, the read the site's own pages use; the documented market reads do not say). The script then makes it public in one case only: **the site says it is unlisted, and it passes every check above, opening prices included.** So a run never makes public what an earlier run refused to.

- **Unlisted:** an earlier run created it and did not finish. It gets every check a new market does. If it passes, it is made public; if not, the run stops there with the same message the first run gave.
- **Public:** the same checks apart from the opening prices, which trading has moved. Nothing is sent to the site for it. If a set has answers its creator added since it opened, the run names them and goes on.
- **The site does not say** (that read is undocumented and could change): checked as a public one and left as it is. The run says so and goes on with the other markets. If the market turns out to be unlisted, check it on the site and make it public by hand. A read that fails counts the same: the run prints why and goes on.

Each market that was already there is read again just before anything is done with it, so the verdict is on the market as it is at that moment.

**If the site gives no clear answer to a create** (a timeout or a server error), the script cannot tell whether the market now under the id is the one it just asked for, or whether it is still unlisted: another run may have created it and made it public. So it looks for the market and treats it as one that was already there, by the three cases above.

**The site keeps its answer to "is it public?" for one second**, and a request cannot ask it not to. So before the script asks again about a market it has already asked about, or has just tried to create, it waits that second out: it never acts on the answer it was given earlier. What is left is narrow. If someone else makes a market public in the very second before the script asks, the script can send that market one publish too. That leaves the market as it is (the site notes one more edit in its history).

So if a run stops after creating a market unlisted and the rules in `markets.ts` are then changed, the next run stops at that market: its description is no longer the one in the list. Make the two say the same thing (edit the description on the site, or the list) and run again. The same happens if a description is edited on the site and the list is not. A market left unlisted for any other reason (a price that is not the one in the list, an answer nobody listed) stops every later run the same way, until it is put right or made public by hand on the site.

It refuses to start if the key's account is not `--creator-username`, if that account is not one the page reads, or if the run would cost more than `--max-mana` or more than the account holds.

## After creating

A line appears on /ai once its market has 15 traders, a few minutes after the fifteenth. Until then two older markets stand in. One asks when a quantum computer factors RSA-2048 and draws "Encryption breaks". The other asks when the median software engineer becomes unemployable, which is narrower than "Work dries up", so its line is named "Software jobs dry up" until the series' own market takes over.

Each answer needs resolving by hand when its year's figure comes out. Three have a figure that is not the first one published: GDP resolves on the figure as it stands at the end of March of the year after, never on an earlier estimate, college enrollment resolves on the final fall count, never the preliminary one, and the lung cancer rate resolves on final death data, never provisional. If the thing happens early, resolve that year's answer and every later one YES.

## The to-do list's sets

"AI's to-do list" is mostly markets that were already on the site. The sets add things nobody had asked: three markets, each a set of separate yes/no answers with one deadline, the end of 2030. An item of the list is one answer, and a bet on the item is a bet on that answer.

| Set           | Question                                                           | Answers |
| ------------- | ------------------------------------------------------------------ | ------- |
| Medicine      | Which of these medical firsts will happen by the end of 2030?      | 8       |
| Science       | Which of these science firsts will happen by the end of 2030?      | 6       |
| Everyday life | Which of these AI and robot firsts will happen by the end of 2030? | 6       |

The answers' words are in `common/src/ai-board.ts` (`AI_BOARD_SET_ITEMS`), because the page finds an answer by its words. The rule for each answer, the opening odds and the topics are in [board-sets.ts](board-sets.ts). The dry run prints all of it.

What differs from the series:

- **The creating account can add answers later** (nobody else can), so a thing can join the list without a new market. To add one: add the answer on the site with its rule in the description, add the same words to `AI_BOARD_SET_ITEMS` and the same rule to `board-sets.ts`, and deploy. After adding an answer and its rule on the site, update both lists before running the script again. A changed description stops the run until it matches the list.
- **An item shows its odds once its market has 15 traders and its own answer has 5.** Until then it is listed under "No odds yet".
- **Winding the list back shows these items as "Not asked yet"** for every month before their market opened. An answer added later is "Not asked yet" for every month before it was added.
- **Each answer resolves by hand** when the thing happens, or NO at the start of 2031. Only things that happen after the market opened count. Scrolls read before then count toward the ten, but the tenth must be read after the market opened.

```powershell
# Dry run: prints every set in full. Reads and writes nothing on the site.
npx ts-node --transpile-only ai-series/create-ai-series.ts --list board

# Read-only check against the site.
npx ts-node --transpile-only ai-series/create-ai-series.ts --list board --online --env prod

# Create.
$env:MANIFOLD_API_KEY = '<the creating account''s API key>'
npx ts-node --transpile-only ai-series/create-ai-series.ts --list board --apply `
  --env prod --creator-username ManifoldAI --max-mana 3000
Remove-Item Env:MANIFOLD_API_KEY
```

`--list all` runs both lists (ten markets, M10,000). `--only` takes a set's key: `medicine`, `science` or `life`. `--liquidity-tier 10000` costs M10,000 a set, M30,000 for the three: at the default each answer starts with little liquidity, so early prices move easily.

Before creating, read the dry run as a trader would. The opening odds are starting guesses from a quick read of where each thing stood in December 2026, and each rule is the whole test: once people have traded an answer, its rule can't fairly be changed.

## Tests

From the repo root:

```bash
TS_NODE_PROJECT=backend/scripts/tsconfig.json TS_NODE_TRANSPILE_ONLY=1 \
node --no-experimental-strip-types -r ts-node/register -r tsconfig-paths/register \
  --test backend/scripts/ai-series/markets.test.ts backend/scripts/ai-series/board-sets.test.ts
```

They check every payload against the create endpoint's own schema, that the page reads a market created from a list as the odds it was opened at, and that a description comes back from the site's own text conversion as the one the script expects. `npx tsc --noEmit -p backend/scripts` typechecks the scripts (CI doesn't).

`--apply` has not been run anywhere: there was no API key to test it with. The first real run should be one market (`--only "^encryption$"`, or `--list board --only "^life$"`) on dev or prod, then a look at the market before the rest.
