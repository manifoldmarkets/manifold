// AskManifold: when an allowed X account tags the bot, draft a Manifold market from the tweet,
// create it on that person's paired Manifold account, and reply with the link.
import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import { TwitterApi } from 'twitter-api-v2';
import { draftMarket, createMarket, formatReply, parseConfirmation, newIdempotencyKey, dryRun, longPosts, manifoldIsDev } from './core.js';

const {
  X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET,
  ALLOWED_USERNAME, MANIFOLD_API_KEY, ACCOUNTS,
  POLL_SECONDS = '90',
  MAX_DRAFTS_PER_DAY = '40',  // Claude drafts (proposals, questions, declines) per day, all accounts
  MAX_MARKETS_PER_DAY = '10', // markets created per day, all accounts
  // What to tell someone who isn't on the list, once per account ever. Empty = say nothing.
  STRANGER_REPLY = '',
  STATE_FILE = './state.json',
} = process.env;

// Stop with a clear message if a required setting is missing, instead of a confusing crash later.
const missing = ['X_API_KEY', 'X_API_SECRET', 'X_ACCESS_TOKEN', 'X_ACCESS_SECRET',
  'ANTHROPIC_API_KEY'].filter(k => !process.env[k]);
if (!ACCOUNTS && !(ALLOWED_USERNAME && MANIFOLD_API_KEY)) missing.push('ACCOUNTS (or ALLOWED_USERNAME + MANIFOLD_API_KEY)');
if (missing.length) {
  console.error(`Missing settings: ${missing.join(', ')}. Add them to .env (or the server's secrets) and start again.`);
  process.exit(1);
}

// Who can use the bot, and which Manifold account each person's markets are created on.
// ACCOUNTS is JSON: {"TestManifold": "<that person's Manifold API key>", "ManifoldMarkets": "..."}.
// Adding someone = one more entry, then restart. Without ACCOUNTS, the single
// ALLOWED_USERNAME + MANIFOLD_API_KEY pair is used.
let accounts;
try { accounts = ACCOUNTS ? JSON.parse(ACCOUNTS) : { [ALLOWED_USERNAME]: MANIFOLD_API_KEY }; }
catch { console.error('ACCOUNTS is not valid JSON.'); process.exit(1); }
accounts = Object.fromEntries(Object.entries(accounts).map(([h, k]) => [h.replace(/^@/, '').toLowerCase(), k]));
const keyFor = (handle) => accounts[handle?.toLowerCase()];

const x = new TwitterApi({
  appKey: X_API_KEY, appSecret: X_API_SECRET,
  accessToken: X_ACCESS_TOKEN, accessSecret: X_ACCESS_SECRET,
});

// ---------- state (last mention seen + processed ids) ----------
function loadState() {
  let s;
  try { s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { s = {}; }
  return { sinceId: null, done: [], pending: {}, ...s };
}
function saveState(s) {
  s.done = s.done.slice(-500);
  const cutoff = Date.now() - PENDING_DAYS * 864e5; // forget proposals nobody answered
  for (const [id, p] of Object.entries(s.pending)) if (p.at < cutoff) delete s.pending[id];
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

// The "Market's up" message is a quote post of the original prediction, so the finished market
// sits on the bot's profile next to the tweet it came from. Everything else is a normal reply.
// If the prediction can't be quoted (a locked account), it's a normal reply too.
async function postTo(text, tweetId, quoteId) {
  if (!quoteId) return x.v2.reply(text, tweetId);
  try { return await x.v2.tweet(text, { quote_tweet_id: quoteId }); }
  catch (e) {
    if (isRateLimit(e) || /duplicate/i.test(JSON.stringify(e.data ?? e.message))) throw e;
    console.error('quote post refused, replying instead:', e.message);
    return x.v2.reply(text, tweetId);
  }
}

// Pacing. X quietly hides accounts whose replies come in bursts (posts show as "This post is
// unavailable" in threads and don't notify anyone), which is what happened after a day of rapid
// testing. So the bot posts at most once a minute and 15 times an hour; anything over waits its turn.
const MIN_GAP_MS = 60_000, PER_HOUR = 15, HOUR_MS = 3_600_000;
const postTimes = [];
async function waitForTurn() {
  for (;;) {
    const now = Date.now();
    while (postTimes.length && now - postTimes[0] >= HOUR_MS) postTimes.shift();
    const sinceLast = now - (postTimes.at(-1) ?? 0);
    const wait = Math.max(MIN_GAP_MS - sinceLast, postTimes.length >= PER_HOUR ? postTimes[0] + HOUR_MS - now : 0);
    if (wait <= 0) { postTimes.push(now); return; }
    console.log(`pacing: waiting ${Math.ceil(wait / 1000)}s before the next post`);
    await new Promise(r => setTimeout(r, wait));
  }
}

async function realReply(text, tweetId, { quote } = {}) {
  if (dryRun) {
    const fakeId = `dry-${Date.now()}`;
    console.log(`[dry run] would reply to ${tweetId} (as ${fakeId}):\n${text}\n`);
    return fakeId;
  }
  await waitForTurn();
  const logPosted = (id, t) => console.log(`replied ${id} to ${tweetId} (${t.length} chars): ${t.split('\n')[0].slice(0, 80)}`);
  try {
    const res = await postTo(text, tweetId, quote);
    logPosted(res.data.id, text);
    return res.data.id;
  } catch (e) {
    // X refuses a post identical to an earlier one ("Scrapped it.", a limit message). Add the time
    // so it's different, and try once more.
    if (!/duplicate/i.test(JSON.stringify(e.data ?? e.message))) throw e;
    const time = new Date().toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
    const res = await postTo(`${text}\n\n(${time} ET)`, tweetId, quote);
    logPosted(res.data.id, text);
    return res.data.id;
  }
}

// Posts over 280 characters (Premium) come with only the first part in `text`; X sends the
// whole post in note_tweet when it's asked for.
function fullText(t) {
  return t.note_tweet?.text ?? t.text;
}

// X gives times in UTC; the guide works in ET, so an evening post keeps its US date.
function etDate(iso) {
  return iso ? new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) : '';
}

// Removes the @handles X puts at the start of a reply, and the bot's own handle anywhere, but keeps
// handles that are part of the prediction ("Tesla will outsell @Ford"). Also drops t.co links.
function stripHandles(text) {
  const bot = new RegExp(`@${deps.botName}\\b`, 'gi');
  return text
    .replace(/^(\s*@\w+)+/, '')
    .replace(bot, '')
    .replace(/https:\/\/t\.co\/\w+/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

const PENDING_DAYS = 7;
// Everything that reaches outside (X, Claude, Manifold) goes through here, so the rehearsal
// test (test/flows.test.js) can swap in fakes.
export const deps = { reply: realReply, draftMarket, createMarket, botId: null, botName: 'AskManifold' };
const reply = (...a) => deps.reply(...a);
const startedAt = Date.now();

// Post the bot's response (proposal, question or decline). All three wait for his reply
// (a decline can be challenged), so we remember them, keyed by the id of the tweet we just posted.
// Each proposal gets its own idempotency key, so confirming it twice can't make two markets.
async function respond(state, d, convo, replyToId) {
  let postedId;
  try { postedId = await reply(formatReply(d), replyToId); }
  catch (e) {
    // If X won't take a long post (e.g. Premium lapsed), send the 280-character version instead.
    if (!longPosts || isRateLimit(e)) throw e;
    console.error('long post refused, sending the short version:', e.message);
    postedId = await reply(formatReply(d, { short: true }), replyToId);
  }
  const key = d.action === 'propose' ? newIdempotencyKey() : undefined;
  state.pending[postedId] = { ...convo, last: d, key, at: Date.now() };
}

export async function handleMention(state, m, includes, users) {
  const author = users.get(m.author_id);
  const apiKey = keyFor(author?.username);
  if (!apiKey) { // not on the list
    state.greeted ??= [];
    if (!STRANGER_REPLY || state.greeted.includes(m.author_id)) return;
    state.greeted.push(m.author_id);
    await reply(STRANGER_REPLY, m.id);
    return;
  }

  const parentRef = m.referenced_tweets?.find(r => r.type === 'replied_to');
  let text = stripHandles(fullText(m));

  // 1. He's replying to one of our proposals or questions.
  const pending = parentRef && state.pending[parentRef.id];
  if (pending) {
    if (m.author_id !== pending.requesterId) return; // only whoever started the conversation can answer it
    // If the reply quotes another tweet (e.g. "more context here:"), read that tweet as part of it.
    const quoted = m.referenced_tweets?.find(r => r.type === 'quoted');
    const quotedTweet = quoted && includes.find(t => t.id === quoted.id);
    if (quotedTweet) {
      const by = users.get(quotedTweet.author_id)?.username ?? 'unknown';
      text = `${text}\n[Quoted tweet by @${by}, posted ${etDate(quotedTweet.created_at) || 'unknown date'}: "${stripHandles(fullText(quotedTweet))}"]`.trim();
    }
    if (!text) return; // just a tag with no answer; keep waiting
    const { sourceText, tweetUrl, last, requesterId, who, key } = pending;
    // A reply under "Scrapped it." brings the last proposal back exactly as it was (no redraft).
    if (pending.scrapped) {
      if (parseConfirmation(text) === 'cancel') return; // "no" again: leave it scrapped
      delete state.pending[parentRef.id];
      const postedId = await reply(`Here it is again.\n\n${formatReply(last)}`, m.id);
      state.pending[postedId] = { ...pending, scrapped: false, at: Date.now() };
      return;
    }
    // The proposal stays open until this step has worked, so after a failure "yes" can be sent again.
    if (last.action === 'propose') {
      const answer = parseConfirmation(text);
      if (answer === 'yes') {
        let url;
        useToday(state, 'markets', "I've hit today's limit for new markets. Reply \"yes\" again tomorrow and I'll create it.");
        try { url = await deps.createMarket(last, tweetUrl, key, apiKey, { text: sourceText, author: who?.author, postedAt: who?.postedAt }); }
        catch (e) { console.error('create failed:', e.message);
          const why = /\b(401|403)\b/.test(e.message) ? "Manifold didn't accept the API key linked to your account."
            : /\b5\d\d\b/.test(e.message) ? 'Manifold had a hiccup.' : 'Something went wrong on my end.';
          throw new Failed(e, `Couldn't create the market. ${why} Reply "yes" to try again.`); }
        console.log(`created: ${last.question} -> ${url}`);
        await reply(`Market's up: ${url}`, m.id, { quote: tweetUrl.match(/status\/(\d+)/)?.[1] });
        // Only now: if posting the link failed, the retry finds the proposal, and the same
        // idempotency key gets the existing market's link back instead of a second market.
        delete state.pending[parentRef.id];
        return;
      }
      if (answer === 'cancel') {
        delete state.pending[parentRef.id];
        // Keep the conversation for the usual 7 days, so a change of mind can bring it back.
        const postedId = await reply('Scrapped it. Changed your mind? Reply here and I\'ll bring it back.', m.id);
        state.pending[postedId] = { ...pending, scrapped: true, at: Date.now() };
        return;
      }
    }
    // A change to the proposal, an answer to our question, or a challenge to a decline:
    // redraft with the whole conversation.
    const history = [...pending.history, { bot: last, author: text }];
    let d;
    useToday(state, 'drafts', "I've hit today's limit for drafts. Send your reply again tomorrow.");
    try { d = await deps.draftMarket(sourceText, tweetUrl, history, who); }
    catch (e) { throw new Failed(e, "Something went wrong on my end drafting that. Send your reply again and I'll retry."); }
    await respond(state, d, { sourceText, tweetUrl, history, requesterId, who }, m.id);
    delete state.pending[parentRef.id];
    return;
  }

  // 2. New request. If the tag is a quote tweet or a reply, the quoted/replied-to tweet is the
  // prediction (it can be anyone's), and whatever the requester wrote is passed along as instructions.
  // A tag on its own, with no tweet above it, means the mention itself is the prediction.
  const quoteRef = m.referenced_tweets?.find(r => r.type === 'quoted');
  const sourceRef = quoteRef ?? parentRef;
  const parent = sourceRef && includes.find(t => t.id === sourceRef.id);
  const source = parent ?? m;
  // A reply under one of the bot's own tweets that isn't an open conversation: either finished
  // ("Market's up"), or forgotten (older than 7 days, or the bot restarted). Never draft a market
  // about the bot's own words; say it's lost track, unless it was just a "Market's up" thank-you.
  if (parent && deps.botId && parent.author_id === deps.botId) {
    if (!text || /^Market's up/.test(parent.text) || parent.id !== parentRef?.id) return;
    await reply("I've lost track of this conversation (it's over a week old, or I was restarted). Tag me on the original tweet to start again.", m.id);
    return;
  }
  // The tweet they tagged under isn't visible: deleted, or from a locked account.
  if (sourceRef && !parent) {
    await reply("I can't see that tweet. It may have been deleted, or it's from a locked account. Quote it, or paste the prediction in your tag.", m.id);
    return;
  }
  const requestNote = parent ? text : '';
  const who = {
    author: users.get(source.author_id)?.username ?? 'unknown',
    requester: author.username,
    requestNote,
    postedAt: etDate(source.created_at),
  };
  const tweetUrl = `https://x.com/${who.author}/status/${source.id}`;
  const sourceText = stripHandles(fullText(source));
  if (!sourceText && !requestNote) {
    if (parent) await reply("That tweet has no text I can read (I can't see images or video). Tag me again with the prediction written out.", m.id);
    return; // a bare tag with nothing above it: nothing to do
  }

  let d;
  useToday(state, 'drafts', "I've hit today's limit for drafts. Tag me again tomorrow.");
  try { d = await deps.draftMarket(sourceText, tweetUrl, [], who); }
  catch (e) { throw new Failed(e, "Something went wrong on my end drafting that. Tag me again and I'll retry."); }
  await respond(state, d, { sourceText, tweetUrl, history: [], requesterId: m.author_id, who }, m.id);
}

// Daily limits, so a loop or a flood of requests can't run up costs. Counts reset each UTC day.
function useToday(state, kind, tellThem) {
  const day = new Date().toISOString().slice(0, 10);
  if (state.today?.day !== day) state.today = { day, drafts: 0, markets: 0 };
  const max = Number(kind === 'drafts' ? MAX_DRAFTS_PER_DAY : MAX_MARKETS_PER_DAY);
  if (state.today[kind] >= max) throw new Failed(new Error(`daily ${kind} limit (${max}) reached`), tellThem);
  state.today[kind]++;
}

function isRateLimit(e) { return e?.code === 429 || e?.rateLimitError === true; }

// An error worth telling the requester about, with the message to post.
class Failed extends Error {
  constructor(cause, tellThem) { super(cause.message); this.tellThem = tellThem; }
}

async function poll(me, state) {
  const res = await x.v2.userMentionTimeline(me.id, {
    ...(state.sinceId ? { since_id: state.sinceId } : {}),
    max_results: 20,
    expansions: ['author_id', 'referenced_tweets.id', 'referenced_tweets.id.author_id'],
    'tweet.fields': ['author_id', 'referenced_tweets', 'created_at', 'note_tweet'],
    'user.fields': ['username'],
  });
  // A busy spell can bring more than one page of mentions; fetch the rest (up to 100) so none is
  // skipped. Not on the very first run, which only needs to know where to start.
  if (state.sinceId && res.meta?.next_token) await res.fetchLast(100);
  const tweets = res.tweets ?? [];
  if (!tweets.length) return;
  const users = new Map((res.includes?.users ?? []).map(u => [u.id, u]));
  const included = res.includes?.tweets ?? [];

  // First run with no saved state: skip mentions posted before the bot started, instead of
  // replaying them. Anything posted after it started is handled as normal.
  const firstRun = !state.sinceId;
  if (firstRun) {
    const old = tweets.filter(t => Date.parse(t.created_at) < startedAt).length;
    if (old) console.log(`first run: skipping ${old} mention(s) from before the bot started`);
  }

  for (const m of [...tweets].reverse()) { // oldest first
    if (state.done.includes(m.id)) continue;
    if (firstRun && Date.parse(m.created_at) < startedAt) { state.sinceId = m.id; saveState(state); continue; }
    try { await handleMention(state, m, included, users); }
    catch (e) {
      if (isRateLimit(e)) { console.error('X rate limit; will retry from here next round'); saveState(state); return; }
      console.error(`mention ${m.id} failed:`, e.message);
      // Tell them, so a failure isn't silence. If even that reply fails, it's only logged.
      if (e.tellThem) await reply(e.tellThem, m.id).catch(e2 => console.error('failure reply failed too:', e2.message));
    }
    state.done.push(m.id);
    state.sinceId = m.id;
    saveState(state);
  }
}

async function main() {
  // Find out which account we're running as. If X can't be reached, wait and try again.
  let me;
  while (!me) {
    try { me = (await x.v2.me()).data; }
    catch (e) {
      console.error(`couldn't reach X (${e.code ?? e.message}); trying again in 60s`);
      await new Promise(r => setTimeout(r, 60_000));
    }
  }
  console.log(`running as @${me.username}, listening for ${Object.keys(accounts).map(h => '@' + h).join(', ')}, ` +
    `Manifold ${manifoldIsDev ? 'DEV' : 'PRODUCTION'}${longPosts ? ', long posts' : ''}${dryRun ? ', DRY RUN' : ''}`);
  deps.botId = me.id;
  deps.botName = me.username;
  const state = loadState();
  for (;;) {
    try { await poll(me, state); }
    catch (e) { console.error('poll failed:', e.message); }
    await new Promise(r => setTimeout(r, Number(POLL_SECONDS) * 1000));
  }
}

// Cloud Run needs the container to answer HTTP on $PORT to count it as healthy. Only when
// deployed (PORT is set); running locally with `npm start` skips it. Same idea as
// backend/discord-bot/src/server.ts.
if (process.env.PORT && !process.env.ASKMANIFOLD_TEST) {
  http.createServer((req, res) => res.end('AskManifold bot is running')).listen(Number(process.env.PORT), '0.0.0.0');
}

if (!process.env.ASKMANIFOLD_TEST) main();
