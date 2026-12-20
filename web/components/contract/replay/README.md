# Market video replay

The market header and existing share panels offer **Share → Create replay** on public play-money CPMM markets with activity. Once `liveContract.isResolved` is true, a second action appears below the chart. Closing for trading alone does not trigger the prompt.

The editor is a client-only dynamic import. It reads the active environment’s public market, bets and profile endpoints without cookies or account tokens. No video is uploaded. Close the dialog to cancel an import or export. Use current Chrome or Edge with WebCodecs for local MP4 export. Long edits over 150 seconds need a writable file handle. Audio requires AAC support.

## Reading a replay

- Dates and times refer to executions in UTC. Playback compresses the gaps between trades. The chart uses the market quote, which can differ from an individual fill price.
- Multiple-answer replays follow one selected answer. Both orientations of a fixed two-answer matchup are combined. Public order fills at one timestamp are grouped per order.
- Up to 72 accounts are illustrated using signed net shares at sampled times. The bubble count does not determine the odds. Positions are estimates. Current images are cropped to circles, with initials or numbers for unavailable images.
- Highlights count all qualifying entries but sample the visible log. Every trade gives each entry screen time. The biggest move of at least 20 percentage points within 48 hours can become the opening hook.
- The overall trader figure uses the market’s published count when available. It can differ from the number of distinct accounts in the raw records. A single answer uses its own observed count.

## Local checks

From the web workspace in PowerShell, with the monorepo dependencies installed, run

```powershell
$env:TS_NODE_COMPILER_OPTIONS='{"module":"CommonJS","moduleResolution":"node","jsx":"react-jsx"}'
node --test -r ts-node/register/transpile-only -r tsconfig-paths/register components/contract/replay/model.test.ts
yarn tsc --noEmit
```

Check a resolved binary market, an open market and an answer switch. Verify the menu still copies the market link, preview and scrub a large trade, and export with and without identities or sound. Check that the odds, calendar date and UTC time agree between preview and saved film.

The original 37-second score and the Geist font are under `web/public/replay`. The font license accompanies the asset. No example market data or user images are bundled.
