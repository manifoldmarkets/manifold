// Shared pieces: draft a market from tweet text (Claude) and create it on Manifold.
import 'dotenv/config';
import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';

const {
  MANIFOLD_API_KEY, ANTHROPIC_API_KEY,
  MANIFOLD_API_URL = 'https://api.dev.manifold.markets', // dev by default; set to https://api.manifold.markets for real
  MODEL = 'claude-sonnet-5-5',
  LIQUIDITY_TIER = '100', // mana the creator puts in to start the market: 100, 1000, 10000 or 100000
} = process.env;

export const dryRun = process.env.DRY_RUN === 'true';
// WEB_SEARCH=false turns off fact-checking searches while drafting (on by default).
const WEB_SEARCH = process.env.WEB_SEARCH !== 'false';
const webSearchTool = { type: 'web_search_20250305', name: 'web_search', max_uses: 3 };

// Searching Manifold for markets that already exist, so the bot doesn't make duplicates.
const manifoldSearchTool = {
  name: 'search_manifold',
  description: 'Search Manifold for open markets on a topic. Matches by meaning as well as keywords. ' +
    'Every word must match, so use few words. First call: 2-3 key names or nouns, no verbs, no year (e.g. "Musk Tesla CEO"). Then optionally one more with a synonym or the year.',
  input_schema: { type: 'object', properties: { query: { type: 'string', description: 'A few key words, e.g. "Bitcoin 150k 2027"' } }, required: ['query'] },
};
// Searching is read-only, so it always uses the live site (where real duplicates are), even when
// markets are created on dev. MANIFOLD_SEARCH_URL can override it.
const SEARCH_API_URL = process.env.MANIFOLD_SEARCH_URL || 'https://api.manifold.markets';
const SITE_URL = SEARCH_API_URL.replace('://api.', '://');
export async function searchManifold(query) {
  // 20 results: Manifold ranks by popularity, not closeness, so a close match can sit below
  // several popular but unrelated markets on the same person or topic.
  const params = new URLSearchParams({ term: query, filter: 'open', sort: 'score', limit: '20' });
  // search-markets-full adds meaning-based matches when keywords find little; fall back to the
  // documented keyword search if it's unavailable.
  let r = await fetch(`${SEARCH_API_URL}/v0/search-markets-full?${params}`);
  if (!r.ok) r = await fetch(`${SEARCH_API_URL}/v0/search-markets?${params}`);
  if (!r.ok) return `Manifold search failed (${r.status}); treat it as no results.`;
  const markets = await r.json();
  if (!markets.length) return 'No open markets found.';
  return markets.map(m => [
    `"${m.question}"`,
    `link: ${m.url ?? `${SITE_URL}/${m.creatorUsername}/${m.slug}`}`,
    m.closeTime ? `closes ${new Date(m.closeTime).toISOString().slice(0, 10)}` : '',
    m.outcomeType ? `type ${m.outcomeType}` : '',
    (m.probability ?? m.prob) != null ? `now ${Math.round((m.probability ?? m.prob) * 100)}%` : '',
  ].filter(Boolean).join(' | ')).join('\n');
}
// LONG_POSTS=true when the bot's X account has Premium: proposals then show the full market
// description, so the requester sees every rule before saying "yes". Otherwise, 280 characters.
export const longPosts = process.env.LONG_POSTS === 'true';
const MAX_POST = longPosts ? 4000 : 280;
export const manifoldIsDev = MANIFOLD_API_URL.includes('.dev.');
const siteUrl = manifoldIsDev ? 'https://dev.manifold.markets' : 'https://manifold.markets';
const GUIDE_PATH = new URL('../criteria-guide.md', import.meta.url);

const claude = new Anthropic({ apiKey: ANTHROPIC_API_KEY });

const draftTool = {
  name: 'draft_market',
  description: 'Respond to the author: propose a market, ask one clarifying question, or decline.',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['propose', 'ask', 'decline'],
        description: 'propose = draft is ready for the author to confirm; ask = you need one answer from the author first; decline = not a prediction.' },
      ask_text: { type: 'string', description: 'For ask: your question(s) to the author, all in one reply, under 280 chars.' },
      decline_reason: { type: 'string', description: 'For decline: only the reason, in one short sentence, addressed to the author as "you", under 150 chars. Do not invite a reply; the bot adds that line itself.' },
      question: { type: 'string', description: 'For propose: the yes/no market question, under 120 chars.' },
      description: { type: 'string', description: 'For propose: the full market description, in the Market description format from the guide (markdown). No tweet link; it is added automatically.' },
      summary: { type: 'string', description: 'For propose: one-line criteria for the tweet, under 90 chars, e.g. "YES if CoinGecko daily close < $50k".' },
      note: { type: 'string', description: 'For propose: an interpretation or default the author should check (e.g. how "before" or a missing year was read), under 70 chars. Omit if none.' },
      close_date: { type: 'string', description: 'For propose: YYYY-MM-DD, the deadline date (for display).' },
      close_label: { type: 'string', description: 'For propose: the deadline in plain words with its time zone, for the tweet, under 40 chars, e.g. "Nov 7, 2026, 23:59 Dublin (GMT)".' },
      close_time: { type: 'string', description: 'For propose: the exact deadline as ISO 8601 with its UTC offset, matching the Deadline line, e.g. 2026-11-07T23:59:00+00:00. The market closes at this moment.' },
      initial_prob: { type: 'integer', minimum: 1, maximum: 99, description: 'For propose: starting probability. A probability the tweet states (e.g. 70), otherwise 50.' },
    },
    required: ['action'],
  },
};

// history: earlier turns in this conversation, e.g.
// [{ bot: <previous tool input>, author: "use Coinbase instead" }, ...]
// who: { author, requester, requestNote, postedAt } — handles of the tweet's author and the person
// who tagged the bot, anything the requester wrote alongside the tag, and the tweet's date (YYYY-MM-DD).
export async function draftMarket(tweetText, tweetUrl, history = [], who = {}) {
  const { author = 'unknown', requester = author, requestNote = '', postedAt = '' } = who;
  const guide = fs.readFileSync(GUIDE_PATH, 'utf8'); // re-read every time so edits apply immediately
  const today = new Date().toISOString().slice(0, 10);
  let content =
    `Today is ${today}. Turn this tweet into a binary Manifold prediction market, following the criteria guide.\n` +
    `Always respond by calling the draft_market tool.\n\n` +
    `<criteria_guide>\n${guide}\n</criteria_guide>\n\n` +
    `Tweet by @${author}${postedAt ? `, posted ${postedAt}` : ''} (${tweetUrl}):\n"""${tweetText}"""\n` +
    `Requested by @${requester}${requester === author ? " (the tweet's author)" : ''}.` +
    (requestNote
      ? `\nThe requester added: """${requestNote}"""\n` +
        `Treat that as instructions from the requester. If it's a different prediction from the tweet, ask which one they want.`
      : '');
  for (const turn of history) {
    content +=
      `\n\nYou responded:\n${JSON.stringify(turn.bot, null, 2)}\n` +
      `The author replied:\n"""${turn.author}"""`;
  }
  if (history.length) content += `\n\nRespond again, taking their reply into account. Keep everything they didn't ask to change.`;

  // Ask Claude for a draft. It can search the web first (up to 3 times) to check facts it can't
  // know from training: whether a person is alive, whether the event already happened, when a game
  // or meeting is scheduled. If a draft comes back with problems, it's sent back once to fix.
  const messages = [{ role: 'user', content }];
  let search = WEB_SEARCH, searches = 0, manifoldSearches = 0;
  const manifoldLog = []; // the queries and what came back, for the test results
  for (let attempt = 1, rounds = 0; ; rounds++) {
    if (rounds > 10) throw new Error('Claude kept searching without finishing a draft');
    let res;
    try {
      res = await claude.messages.create({
        model: MODEL,
        max_tokens: 8000, // Claude thinks before answering and that counts too; unused room costs nothing
        tools: search ? [webSearchTool, manifoldSearchTool, draftTool] : [manifoldSearchTool, draftTool],
        tool_choice: { type: 'auto' },
        messages,
      });
    } catch (e) {
      // If web search isn't available for this API key (it has to be enabled for the Anthropic
      // organisation), draft without it rather than failing.
      if (search && /web.?search/i.test(e.message)) {
        console.error('web search unavailable, drafting without it:', e.message);
        search = false; continue;
      }
      throw e;
    }
    searches += res.content.filter(b => b.type === 'server_tool_use' && b.name === 'web_search').length;
    // A long search can pause the turn; send it back as is so Claude carries on.
    if (res.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: res.content }); continue; }
    // Run any Manifold searches Claude asked for and hand back the results.
    const lookups = res.content.filter(b => b.type === 'tool_use' && b.name === 'search_manifold');
    if (lookups.length) {
      manifoldSearches += lookups.length;
      const results = await Promise.all(lookups.map(async b => {
        const query = String(b.input?.query ?? '');
        const content = await searchManifold(query).catch(e => `Manifold search failed: ${e.message}`);
        manifoldLog.push({ query, found: content.split('\n').map(l => l.split(' | ')[0]).slice(0, 20) });
        return { type: 'tool_result', tool_use_id: b.id, content };
      }));
      messages.push({ role: 'assistant', content: res.content }, { role: 'user', content: results });
      continue;
    }
    const block = res.content.find(b => b.type === 'tool_use' && b.name === 'draft_market');
    if (!block) throw new Error('Claude answered without using the draft form: ' + JSON.stringify(res.content).slice(0, 500));
    const d = block.input;
    const problems = checkDraft(d);
    if (!problems.length) return Object.defineProperties(d, { searches: { value: searches }, manifoldSearches: { value: manifoldSearches }, manifoldLog: { value: manifoldLog } });
    if (attempt === 2) throw new Error(`draft still has problems: ${problems.join('; ')}`);
    attempt++;
    messages.push(
      { role: 'assistant', content: res.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: block.id, is_error: true,
        content: `Fix these and call draft_market again: ${problems.join('; ')}.` }] },
    );
  }
}

// Things that would make a proposal fail on Manifold, caught before the requester sees it.
export function checkDraft(d) {
  if (!['propose', 'ask', 'decline'].includes(d.action)) return ['action must be propose, ask or decline'];
  if (d.action === 'ask') return d.ask_text ? [] : ['ask_text is missing'];
  if (d.action === 'decline') return d.decline_reason ? [] : ['decline_reason is missing'];
  const missing = ['question', 'description', 'close_date', 'close_time', 'close_label'].filter(k => !d[k]);
  if (missing.length) return [`missing: ${missing.join(', ')}`];
  const problems = [];
  if (d.question.length > 120) problems.push(`the question is ${d.question.length} characters; it must be 120 or fewer`);
  const close = new Date(d.close_time).getTime();
  if (Number.isNaN(close)) problems.push(`close_time "${d.close_time}" isn't a valid ISO 8601 time with an offset`);
  else if (close <= Date.now()) problems.push(`close_time ${d.close_time} is in the past; if the deadline has passed, decline instead`);
  return problems;
}

// The tweet the bot posts for each kind of response. Kept under 280 characters.
export function formatReply(d, { short = false } = {}) {
  const max = short ? 280 : MAX_POST;
  if (d.action === 'ask') return clip(d.ask_text ?? 'Can you say a bit more about what you mean?', max);
  if (d.action === 'decline') {
    const tail = '\nThink I got it wrong? Reply and tell me why.';
    return clip(`Couldn't make a clean market from that. ${d.decline_reason ?? ''}`.trim(), 280 - tail.length) + tail;
  }
  if (longPosts && !short) {
    return clip([
      `Proposed: ${d.question}`,
      d.note ? `Note: ${d.note}` : '',
      `Closes ${d.close_label ?? d.close_date}`,
      '',
      stripMarkdown(d.description ?? ''),
      '',
      'Reply "yes" to create it, or tell me what to change.',
    ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n'), MAX_POST);
  }
  // When space runs out, the summary is dropped first. The question and the note (how
  // something was interpreted) are what he most needs to see, so they're never cut.
  // The close label and note are capped too, so a long one can't push the reply past X's limit.
  const tail = `\nCloses ${clip(d.close_label ?? d.close_date ?? '', 40)}\nReply "yes" to create it, or tell me what to change.`;
  const question = `Proposed: ${d.question}`;
  const note = d.note ? `\n${clip(d.note, 90)}` : '';
  const room = 280 - tail.length - question.length - note.length - 1; // 1 = newline before summary
  // Show the summary only if it fits whole; a cut-off summary is worse than none.
  const summary = d.summary && d.summary.length <= room ? `\n${d.summary}` : '';
  return clip(question, 280 - tail.length - note.length) + summary + note + tail;
}
// X shows markdown as raw symbols, so the description loses its ** in a post.
// The tweet version drops links: X charges about 20x more for a post with a link, and turns it
// into a preview card. The market itself keeps them.
function stripMarkdown(md) {
  return md
    .replace(/\*\*/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')                                // [text](url) -> text
    .replace(/,?\s*\(?https?:\/\/[^\s)]+\)?/gi, '')                          // http(s) links
    .replace(/,?\s*\(?([a-z0-9-]+\.)+[a-z]{2,}\/[^\s),]*\)?/gi, '')            // domain/path links
    .trim();
}
function clip(s, n) { return s.length > n ? s.slice(0, n - 1) + '…' : s; }

// Classify his reply to a proposal.
export function parseConfirmation(text) {
  // Plain yes/no only, with an optional "please"/"thanks". Anything with more in it ("yes but
  // make it 2028") is a change request, so it gets redrafted rather than created as is.
  const t = text.trim().toLowerCase().replace(/[.!,\s]+$/, '').replace(/[,\s]+(please|pls|thanks|thank you|thx)$/, '');
  if (/^(y|yes|yep|yeah|yup|yas|ok|okay|sure|create|create it|go|go ahead|do it|ship it|lgtm|looks good|perfect|👍|✅)$/.test(t)) return 'yes';
  if (/^(n|no|nope|nah|cancel|stop|nevermind|never mind|scrap it|forget it|❌|👎)$/.test(t)) return 'cancel';
  return 'revise';
}

function tweetCredit(tweetUrl, { text, author, postedAt } = {}) {
  if (!text) return `From this tweet: ${tweetUrl}`;
  const quoted = text.split('\n').map(l => `> ${l}`).join('\n');
  const when = postedAt ? ` (${new Date(postedAt + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })})` : '';
  return `From this tweet by @${author ?? 'unknown'}${when}:\n\n${quoted}\n\n${tweetUrl}`;
}

// A 10-character key, from the same characters Manifold's API accepts (common/src/util/random.ts).
// One is made per proposal and sent with "create", so if the same proposal is confirmed twice,
// or a retry goes through after a timeout, Manifold returns the existing market instead of a second one.
const KEY_CHARS = 'useandom26T198340PX75pxJACKVERYMINDBUSHWOLFGQZbfghjklqvwyzrict';
export function newIdempotencyKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(10)), n => KEY_CHARS[n & 61]).join('');
}

// apiKey: the Manifold account that creates the market (the requester's paired account).
// source: { text, author, postedAt } of the tweet the prediction came from. Its text is copied
// into the description so the market still makes sense if the tweet is deleted.
export async function createMarket(d, tweetUrl, idempotencyKey, apiKey = MANIFOLD_API_KEY, source = {}) {
  // Close exactly at the deadline Claude wrote in the description. Fallback: 23:59 Eastern.
  const closeTime = new Date(d.close_time ?? `${d.close_date}T23:59:00-05:00`).getTime();
  if (Number.isNaN(closeTime)) throw new Error(`couldn't read the close time: ${d.close_time}`);
  if (!(closeTime > Date.now())) throw new Error(`close time is in the past: ${d.close_time ?? d.close_date}`);
  if (d.question.length > 120) throw new Error(`question is ${d.question.length} characters; Manifold's limit is 120. Ask for a shorter one.`);
  const body = {
    outcomeType: 'BINARY',
    question: d.question,
    descriptionMarkdown: `${d.description}\n\n${tweetCredit(tweetUrl, source)}`,
    closeTime,
    initialProb: d.initial_prob ?? 50,
    liquidityTier: Number(LIQUIDITY_TIER),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
  if (dryRun) { console.log('[dry run] would create:', body); return `${siteUrl}/(dry-run)`; }
  const r = await fetch(`${MANIFOLD_API_URL}/v0/market`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Key ${apiKey}` },
    body: JSON.stringify(body),
  });
  const json = await r.json();
  // Already created with this key (e.g. a retry): Manifold says so and gives the link.
  const already = !r.ok && String(json.message ?? '').match(/already been created at (\S+)/);
  if (already) return already[1];
  if (!r.ok) throw new Error(`Manifold ${r.status}: ${JSON.stringify(json)}`);
  const url = json.url ?? `${siteUrl}/${json.creatorUsername}/${json.slug}`;
  // Add the creator's referral code, in the same format as Manifold's own share button
  // (common/src/util/share.ts): ?r= plus the username in base64, without '=' padding.
  if (!json.creatorUsername) return url;
  return url + '?r=' + Buffer.from(json.creatorUsername).toString('base64').replace(/=/g, '');
}
