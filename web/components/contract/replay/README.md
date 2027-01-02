# Market video replay

The market header and existing share panels offer **Share → Create replay** on public play-money CPMM markets with activity. Once `liveContract.isResolved` is true, a second action appears below the chart. Closing for trading alone does not trigger the prompt.

The editor is a client-only dynamic import. It reads the active environment’s public market, bets and profile endpoints without cookies or account tokens. No video is uploaded. Close the dialog to cancel an import or export. Use current Chrome or Edge with WebCodecs for local MP4 export. Touch devices default to 30 fps and save directly to disk above 90 seconds. Other devices default to 60 fps and save directly to disk above 150 seconds. Longer edits require a writable file handle. The editor checks H.264 and, for sound, AAC support before enabling export. Preview remains available without an encoder.

Reopening the same resolved market within a minute can reuse up to 20,000 trade records in memory. The market metadata is checked again on each open, and new trades or market updates invalidate the snapshot. Portraits and chart notes are fetched separately.

## Customizing a replay

Pick a template, preview it and choose **Export MP4**. **Market story** is the default, called **Leaderboard** on multiple-choice markets. **Quick recap** prioritizes chart history in a 20-second cut. **Trader spotlight** follows one trader’s P&L. **Bet log** makes room for the largest trades. Percentage markets also offer **Crowd conviction** and **Turning points**. On eligible sports matches **Match recap** takes the place of **Turning points** in the gallery. The replay mode selector still offers all supported modes.

Choose a template to set the mode, cut, crowd, log, emphasis and trade pauses. Adjust **Length**, **Trader bubbles**, **Theme**, **Soundtrack**, **Animated bet log** and **Linger on large trades** directly below the templates. **Trader spotlight** also shows a trader search there. You can type a name while the market loads. Total runtime includes chart pauses.

Open **Advanced** to rename the replay, change the replay mode, choose an answer, customize charts, privacy and trade sounds, or adjust export settings. Switching templates preserves your title, event edits, trader selection, privacy preferences, credit, sound and frame rate. Whole-market templates return to all answers on a leaderboard. Signed-in creators can switch off the closing credit. Anonymous mode and guest sessions omit the credit.

The editor opens with a theme preview drawn from the market page while public trades load. Settings survive retries. An answer selected during loading is matched by ID. If it has no executed trades, the editor explains the fallback. Playback starts paused. Export requires the history and either loaded portraits, skipped portraits or anonymous mode. The MP4 encoder loads on demand.

### Replay modes

- **Market history** keeps the original crowd or leaderboard. All five modes share the **Trader bubbles** setting. In the four story modes, traders sit between the chart and the log, and switching bubbles off gives the space back to the chart.
- **Turning points** zooms in on up to three non-overlapping changes in the recorded price over windows of up to 48 hours. After the largest change, secondary moves must be at least four percentage points. The odds and point change refer to the highlighted interval. The rest of the timeline shows the change since opening.
- **Trader spotlight** selects the signed-in user when they have public trades, otherwise the most active participant. Search by name or handle, or choose **Use my trades** to return to your own position. The log follows that account. With bubbles enabled, a larger ringed portrait stays visible over the crowd whenever the trader holds a position, including in **Representative** mode. **View switch** jumps to one of that trader’s crossings when available. Net shares are reconstructed from public fills on the latest traded answer, including opposite exposure on fixed two-outcome markets. **Est. P&L** values all the trader’s open positions in this market at historical odds, adds sales and subtracts purchases. It updates when other traders move the price. The small P&L chart follows the trader from their first fill. **Make P&L the main chart** swaps it with the market chart in both preview and export. The main chart shows gains above zero, losses below it, and the running high and low since entry. For multiple answers, the small chart tracks the latest traded answer while P&L includes all held answers. A dash means they haven’t traded yet or a quote is unavailable. This estimate uses public fills and can differ from the closing card, which uses Manifold’s whole-market profit including settlement, falling back to a trade count when unavailable.
- **Crowd conviction** compares the market’s YES probability with the fraction of current holders whose net position is YES. Each non-flat account counts once, regardless of position size. Select one answer for this view or Turning points on a multiple-choice market.
- **Match commentary** appears for supported football markets with a scheduled kickoff and recorded goal or VAR notes. Scores follow recorded updates in home–away order. Missing early scores remain blank. The clock shows elapsed time from scheduled kickoff including breaks, with the reported minute on notes that supply one. A disallowed goal changes its marker only when the correction is reached.

### Resolution cards

Resolved outcomes take center stage. Crowd conviction shows the share and counts of holders at the last trade, while Trader spotlight shows the selected trader’s profit when available. **Show last traded price** defaults off for resolved markets and individual resolved answers. Turn it on for a separate timestamped line with the last market trade. **View result** previews the closing card. Whole leaderboards and match scoreboards have no single price. Closed markets still awaiting resolution retain their trading status.

### Timing and appearance

Every new replay starts with **Manifold**. Choose **Press**, **Midnight** or **Courtside** to change the look. Switching templates keeps your chosen theme. Switching themes preserves the active template and playhead. The preview and MP4 share the same renderer and logo. The opening card identifies the play-money market. The trade log carries the site address, with a separate signature when the log is hidden.

**% smoothing** starts on. The headline samples observed quotes about three times per second during busy stretches, with priority for highlighted trades, turning points, chart events and the final quote. Leaderboard labels update with the ranked rows. The chart and trade log keep the underlying data. Sales use the direction of their effect on YES. Selling YES is red and selling NO is green.

**Replay markers** sits above **Advanced**. Use **Add marker** or the pencil-plus button beside the playback slider to start at the current trade. Enter a caption and a Pacific date and time, or use **Use playhead** after scrubbing. The editor handles daylight saving transitions and preserves the exact fill time when you leave the timestamp alone. Save to preview the marker. New markers, edited times, captions, short chart labels, visibility and timing are local to this editor session. They survive template changes and appear in the MP4. Closing the creator clears these changes. The creator only reads public notes from `chart_annotations` and never writes them.

**Keep moving** shows the event time and historical quote in the center for up to 1.8 seconds as trades continue. A later event or the result can shorten the pop-up. Use **Pause 1s**, **Pause 2s** or **Pause 3s** for dense stretches, or **Chart only** to skip the pop-up. Change the default for the whole video or override individual markers. Only pauses add runtime. Event lines follow the chart at their original market times. Long captions get shortened automatically. Use **Chart label** to choose the words shown beside the line. Choose **Move label** on a marker to adjust its height under the preview. **Reset** restores automatic placement. **Done** keeps the adjustment across templates and in the export. Its timestamp and historical quote stay fixed. The full-width history chart with a crowd reserves space for up to eight tags, then prioritizes the newest eight. Smaller views keep the lines when labels would collide.

The quote is the last recorded at or before the marker. The editor ignores optional estimates of the price impact. On a leaderboard, a public note tied to one answer pins that answer and its quote. Market-wide notes show the rankings without assigning a probability to the entire market. Replay edits leave official match scores unchanged.

To change a **public chart note**, open the note on the market graph and choose **Edit**. Only its author can change its time, text or estimated probability change. The graph field uses the browser’s local time and shows its Pacific equivalent. Linked comments retain their own text. The authenticated edit route must be deployed before the public edit UI. Replay-only markers work independently.

**Linger on large trades** gives selected orders extra screen time within the chosen duration. Turning it off keeps the highlights, odds changes and event cues. Both lingering and the animated log are optional at all lengths, including **Every trade**.

**Trader bubbles** defaults to **All**. Each holder has a persistent identity, with one shared bubble size across both sides or across the visible leaderboard. Portraits blend into colored dots as the crowd grows. A short trail follows each switch. Selling out and re-entering on the opposite side counts as a switch. Buying the opposite outcome while retaining the original net side does not. Very rapid reversals by a single account can queue for up to 160 ms. The replay retimes the trades and, in extreme cases, extends the cut so each crossing gets at least two frames at 30 fps. **Representative** keeps the earlier sampled layout with up to 72 profiles on a two-sided market, or 144 with the log hidden.

On desktop, export sits below the player while controls scroll independently. **Advanced** opens in place, and its heading stays in reach as you scroll through the settings. On mobile, use **Templates** and **Preview** in the header to jump between them. **Trader bubbles** sits below **Length** in every mode.

Choose **Trader bubbles → None** to remove the crowd from the entire film, including the opening and closing cards. In Market history, with **Animated bet log** enabled, choose **Chart** (or **Rankings**) to emphasize the market or **Bet log** for up to six visible trades. The editor still loads portraits for visible trades. Hide the log as well for a full-height chart. Trader spotlight still uses the selected trader’s profile. On two- and three-answer leaderboards, each answer gets its own full-width price history. Larger boards use a small price chart beside each answer.

**Load more portraits** appears directly below **Public names and avatars** when more photos are available. **Use loaded** stops the current batch so you can export immediately. You can resume the batch in the same place.

Sports titles and answers use the match card's `flagImageCode` helper and flagcdn images in preview and export. If an image is unavailable, the team name or abbreviation remains visible. No portrait setting affects team flags.

**Enlarge avatars on switches** starts on. A crossing briefly brings the trader’s current public photo forward, then the bubble shrinks to its original size. Simultaneous switches share the space. In **All** mode, **View switch** pauses at a real crossing when one is available. Toggle the effect to compare the same frame. Turning off **Public names and avatars** disables the effect.

Click the speaker beside the playhead to open **Preview volume**. The slider adjusts the player, soundtrack auditions and trade sound previews. Use the speaker inside the popover to mute or restore the previous level. Drag to zero and unmute to return to the level before the drag. The slider starts at 100% each time you open the editor and never changes the MP4.

Pick the **Soundtrack** directly below **Theme**. **Listen** plays the selected instrumental track, including while history loads. The default is **Original · Chamber**. The other choices are **Story score**, **Current**, **Arc**, **Momentum**, **Horizon** and **No music**. In **Advanced**, **Preview** next to **Trade sounds** plays the same four seconds of busy trading for either speed setting. While history loads, it plays a short demo. Event sounds are optional. The mix briefly lowers the music for major orders. To export silently, choose **No music** and switch off trade sounds.

**Match sounds to trade pace** starts on. Taps follow the execution times in the replay, even with the log hidden. Dense bursts use quieter taps spaced at least 32 ms apart. Large orders and price swings retain their original cues and a quiet window on both sides. Turning this off restores the original log-based taps spaced at least 280 ms apart. Turning off **Trade sounds** disables both.

**Story score** arranges a score in the browser after loading the trades. The editor identifies the arrangement and plays an excerpt around the turning point. For a comeback, the winning side must have traded at or above 60%, fallen to 35% or less, then reached 60% again and finished at or above 50%. It follows the winning side's recorded quotes, including NO or the winner on a linked leaderboard. The music lifts on the recovery through 50%. Other histories use the biggest qualifying swing (Surge or Drop), or Market pulse, anchored on the largest highlighted order. Changing the edit retimes the notes. No audio service receives market data.

## Reading a replay

- Dates and times use Pacific time (PST or PDT) for each trade or chart event. Playback compresses the gaps between trades. The chart uses the market quote, which can differ from an individual fill price.
- Multiple choice opens on **All answers · Leaderboard**. Switch to an individual answer for its YES and NO chart. The board sorts each answer by its own quote at sampled execution times. Price changes on linked answers include zero-share redemptions, which never create feed entries. Independent odds can total more than 100%. Linked answers added by splitting Other appear when they are created, even between trades.
- Up to eight rows fit at once. In larger fields the top three remain visible and the remaining ranks rotate. Extra time at the final timestamp lets unseen answers appear. A resolved market's result is distinct from its last trading odds.
- Each leaderboard portrait follows the account's largest positive net YES position in shares. NO alone does not identify a favored alternative, except in a fixed two-answer matchup. The log includes both sides and sales. Representative mode shows up to seven profiles per row (five anonymous), or twelve with the log hidden. All mode tracks every positive holder by account. A switch between two visible rows animates across the board. When an answer is off the current page the bubble can only appear on the visible part of the move.
- For binary and individual-answer views, each side counts all distinct accounts with a net public position exceeding 0.01 shares in that direction at that moment. A trader who exits drops out. Public fills at the same instant are grouped per order. Positions are estimates and do not determine the odds. The initial photo budget is 280 public profiles. Enlarging avatars adds up to 512 smaller thumbnails for other traders who switch most often. Missing images use colored dots, initials or numbers. Loading more portraits leaves the movement schedule unchanged.
- New trades enter at the top of the log and push older trades down. Highlighted moves show the order's own before and after YES odds and the difference in percentage points. Initial fills stamped before the order was recorded are grouped at order creation. Later fills of resting orders do not inherit that move. Flat, incompatible or missing odds do not get an arrow.
- Highlights count all qualifying entries but sample the visible log. Every trade gives each entry screen time. The biggest move of at least 20 percentage points within 48 hours can become the opening hook.
- The overall trader figure uses the market’s published count when available. It can differ from the number of distinct accounts in the raw records. A single answer uses its own observed count.

## History limits and linked notes

The creator imports up to 50,000 distinct history records and makes at most 64 page requests before retries. Price-only updates for linked answers count toward the limit. Oversized histories stop with an error instead of exporting an incomplete film. The page hides replay when its existing counts already exceed the record limit.

Opening a replay refreshes the current public text of comment-linked notes. Missing, hidden, deleted, unlisted or empty comments are omitted. Reopen the editor to pick up changes made after it opened.

## Local checks

From the web workspace in PowerShell, with the monorepo dependencies installed, run

```powershell
$env:TS_NODE_COMPILER_OPTIONS='{"module":"CommonJS","moduleResolution":"node","jsx":"react-jsx"}'
node --test -r ts-node/register/transpile-only -r tsconfig-paths/register components/contract/replay/model.test.ts hooks/chart-annotation-updates.test.ts
yarn tsc --noEmit
```

Check a resolved binary market, a linked leaderboard with a lead change, an independent market and an answer switch. Scrub to the middle, change a theme and check the playhead stays in place. Verify the menu still copies the market link, preview and scrub a large trade, and export with and without identities or sound. Check that the odds, calendar date and Pacific time agree between preview and saved film.

The five original 37-second scores, the original instrument samples for the adaptive score and the Geist font are under `web/public/replay`. The font license accompanies the asset. No example market data or user images are bundled.
