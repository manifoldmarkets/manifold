# Market video replay

The market header and existing share panels offer **Share → Create replay** on public play-money CPMM markets with activity. Once `liveContract.isResolved` is true, a second action appears below the chart. Closing for trading alone does not trigger the prompt.

The editor is a client-only dynamic import. It reads the active environment’s public market, bets and profile endpoints without cookies or account tokens. No video is uploaded. Close the dialog to cancel an import or export. Use current Chrome or Edge with WebCodecs for local MP4 export. Long edits over 150 seconds need a writable file handle. Audio requires AAC support.

## Appearance

Choose **Manifold**, **Press**, **Midnight** or **Courtside** in the editor. Customize the accent, title typeface and backdrop independently or reset to the selected preset. Switching themes preserves the playhead. The preview and MP4 share the same renderer and Manifold logo path. The preview starts paused.

## Reading a replay

- Dates and times refer to executions in UTC. Playback compresses the gaps between trades. The chart uses the market quote, which can differ from an individual fill price.
- Multiple choice opens on **All answers · Leaderboard**. Switch to an individual answer for its YES and NO chart. The board sorts each answer by its own quote at sampled execution times. Price changes on linked answers include zero-share redemptions, which never create feed entries. Independent odds can total more than 100%. Late additions appear at the first execution at or after their creation.
- Up to eight rows fit at once. In larger fields the top three remain visible and the remaining ranks rotate. Extra time at the final timestamp lets unseen answers appear. A resolved market's result is distinct from its last trading odds.
- Each leaderboard portrait follows the account's largest positive net YES position in shares. NO alone does not identify a favored alternative, except in a fixed two-answer matchup. The log includes both sides and sales. Up to seven profiles per row are shown, or five numbered circles in anonymous mode.
- For binary and individual-answer views, each side counts all distinct accounts with a net public position exceeding 0.01 shares in that direction at that moment. A trader who exits drops out. Up to 72 selected accounts are illustrated. Public fills at the same instant are grouped per order. Positions are estimates and do not determine the odds. Current images use initials or numbers when unavailable.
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

The original 37-second score and the Geist font are under `web/public/replay`. The font license accompanies the asset. No example market data or user images are bundled.
