# Market video replay

The market header and existing share panels offer **Share → Create replay** on public play-money CPMM markets with activity. Once `liveContract.isResolved` is true, a second action appears below the chart. Closing for trading alone does not trigger the prompt.

The editor is a client-only dynamic import. It reads the active environment’s public market, bets and profile endpoints without cookies or account tokens. No video is uploaded. Close the dialog to cancel an import or export. Use current Chrome or Edge with WebCodecs for local MP4 export. Long edits over 150 seconds need a writable file handle. Audio requires AAC support.

## Customizing a replay

The editor opens with a theme preview drawn from the market page while public trades load. Settings survive retries. An answer selected during loading is matched by ID. If it has no executed trades, the editor explains the fallback. Playback starts paused. Export requires the history and either loaded portraits, skipped portraits or anonymous mode. The MP4 encoder loads on demand.

Choose **Manifold**, **Press**, **Midnight** or **Courtside**. Switching themes preserves the playhead. The preview and MP4 share the same renderer and logo. The opening card identifies the play-money market. The trade log carries the site address, with a separate signature when the log is hidden.

**Linger on large trades** gives selected orders extra screen time within the chosen duration. Turning it off keeps the highlights, odds changes and event cues. Both lingering and the animated log are optional at all lengths, including **Every trade**.

**Trader bubbles** defaults to **Representative**. On the two-sided view it draws up to 72 profiles with the log, or 144 without. **All** shows each current holder once in a settled snapshot. Up to 250 individual portraits fit in the two-sided layout. On markets with more than 500 traders it keeps 96 portrait slots with the log or 160 without. Each remaining holder is represented by a small dot on the corresponding side. Dots are interchangeable. The counters update on every trade while profiles animate between sampled states.

**Listen** plays the selected instrumental track, including while history loads. The default is **Original · Chamber**. The other choices are **Story score**, **Current**, **Arc**, **Momentum**, **Horizon** and **No music**. **Preview** next to **Trade sounds** plays a few ordinary trades followed by a large trade and the biggest trade in isolation. Event sounds are optional. The mix briefly lowers the music for major orders. To export silently, choose **No music** and switch off trade sounds.

**Story score** arranges a score in the browser after loading the trades. The editor identifies the arrangement and plays an excerpt around the turning point. For a comeback, the winning side must have traded at or above 60%, fallen to 35% or less, then reached 60% again and finished at or above 50%. It follows the winning side's recorded quotes, including NO or the winner on a linked leaderboard. The music lifts on the recovery through 50%. Other histories use the biggest qualifying swing (Surge or Drop), or Market pulse, anchored on the largest highlighted order. Changing the edit retimes the notes. No audio service receives market data.

## Reading a replay

- Dates and times refer to executions in UTC. Playback compresses the gaps between trades. The chart uses the market quote, which can differ from an individual fill price.
- Multiple choice opens on **All answers · Leaderboard**. Switch to an individual answer for its YES and NO chart. The board sorts each answer by its own quote at sampled execution times. Price changes on linked answers include zero-share redemptions, which never create feed entries. Independent odds can total more than 100%. Late additions appear at the first execution at or after their creation.
- Up to eight rows fit at once. In larger fields the top three remain visible and the remaining ranks rotate. Extra time at the final timestamp lets unseen answers appear. A resolved market's result is distinct from its last trading odds.
- Each leaderboard portrait follows the account's largest positive net YES position in shares. NO alone does not identify a favored alternative, except in a fixed two-answer matchup. The log includes both sides and sales. Representative mode shows up to seven profiles per row (five anonymous), or twelve with the log hidden. All mode shows a count and up to fourteen profiles per row, or twenty-four with the log hidden. Each remaining supporter gets a dot.
- For binary and individual-answer views, each side counts all distinct accounts with a net public position exceeding 0.01 shares in that direction at that moment. A trader who exits drops out. Public fills at the same instant are grouped per order. Positions are estimates and do not determine the odds. Current images use initials or numbers when unavailable.
- New trades enter at the top of the log and push older trades down. Highlighted moves show the order's own before and after YES odds and the difference in percentage points. Initial fills stamped before the order was recorded are grouped at order creation. Later fills of resting orders do not inherit that move. Flat, incompatible or missing odds do not get an arrow.
- Highlights count all qualifying entries but sample the visible log. Every trade gives each entry screen time. The biggest move of at least 20 percentage points within 48 hours can become the opening hook.
- The overall trader figure uses the market’s published count when available. It can differ from the number of distinct accounts in the raw records. A single answer uses its own observed count.

## Local checks

From the web workspace in PowerShell, with the monorepo dependencies installed, run

```powershell
$env:TS_NODE_COMPILER_OPTIONS='{"module":"CommonJS","moduleResolution":"node","jsx":"react-jsx"}'
node --test -r ts-node/register/transpile-only -r tsconfig-paths/register components/contract/replay/model.test.ts
yarn tsc --noEmit
```

Check a resolved binary market, a linked leaderboard with a lead change, an independent market and an answer switch. Scrub to the middle, change a theme and check the playhead stays in place. Verify the menu still copies the market link, preview and scrub a large trade, and export with and without identities or sound. Check that the odds, calendar date and UTC time agree between preview and saved film.

The five original 37-second scores, the original instrument samples for the adaptive score and the Geist font are under `web/public/replay`. The font license accompanies the asset. No example market data or user images are bundled.
