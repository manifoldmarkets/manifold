// Rehearses every conversation path with fake X, Claude and Manifold: nothing is posted,
// drafted or created. Run with: npm test
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  ASKMANIFOLD_TEST: '1', DRY_RUN: 'false', LONG_POSTS: 'false', STATE_FILE: '/tmp/askmanifold-test-state.json',
  X_API_KEY: 'x', X_API_SECRET: 'x', X_ACCESS_TOKEN: 'x', X_ACCESS_SECRET: 'x', ANTHROPIC_API_KEY: 'x',
  ACCOUNTS: JSON.stringify({ TestManifold: 'key-test', '@OtherAllowed': 'key-other' }),
  MAX_DRAFTS_PER_DAY: '5', MAX_MARKETS_PER_DAY: '2',
});
const { handleMention, deps } = await import('../src/bot.js');

// ---- fakes ----
let posted, drafts, created, nextId, failCreate;
const proposal = { action: 'propose', question: 'Will X happen by Dec 31, 2027, 23:59 ET?', description: '**Resolves YES** if X.',
  summary: 'YES if X', close_date: '2027-12-31', close_time: '2027-12-31T23:59:00-05:00', close_label: 'Dec 31, 2027, 23:59 ET' };
beforeEach(() => {
  posted = []; drafts = []; created = []; nextId = 1000; failCreate = false;
  deps.reply = async (text, replyTo) => { const id = String(nextId++); posted.push({ id, text, replyTo }); return id; };
  deps.draftMarket = async (text, url, history, who) => { drafts.push({ text, history, who }); return { ...proposal }; };
  deps.createMarket = async (d, url, key, apiKey, source) => {
    if (failCreate) throw new Error('Manifold 500: oops');
    created.push({ d, key, apiKey, source }); return 'https://dev.manifold.markets/teststef/x';
  };
});

const USERS = new Map([['1', { username: 'TestManifold' }], ['2', { username: 'stranger' }], ['3', { username: 'OtherAllowed' }], ['9', { username: 'elonmusk' }]]);
const freshState = () => ({ sinceId: '1', done: [], pending: {} });
let mid = 1;
const mention = (author, text, refs = []) => ({ id: `m${mid++}`, author_id: author, text, referenced_tweets: refs, created_at: '2026-12-06T20:00:00Z' });
const SOURCE = { id: 's1', author_id: '9', text: 'X will happen by the end of 2027', created_at: '2026-11-19T02:30:00Z' };
const reply = (id) => [{ type: 'replied_to', id }];

async function startConversation(state) {
  await handleMention(state, mention('1', '@AskManifold', [{ type: 'replied_to', id: 's1' }]), [SOURCE], USERS);
  return posted.at(-1).id; // the bot's proposal tweet
}

test('someone not on the list is ignored', async () => {
  const state = freshState();
  await handleMention(state, mention('2', '@AskManifold make a market', [{ type: 'replied_to', id: 's1' }]), [SOURCE], USERS);
  assert.equal(posted.length, 0); assert.equal(drafts.length, 0);
});

test('a new request drafts from the tweet above, in ET', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  assert.equal(drafts[0].text, 'X will happen by the end of 2027');
  assert.equal(drafts[0].who.author, 'elonmusk');
  assert.equal(drafts[0].who.postedAt, '2026-11-18'); // 02:30 UTC Nov 19 = Nov 18 ET
  assert.match(posted[0].text, /^Proposed: /);
  assert.ok(state.pending[pid]?.key, 'proposal has an idempotency key');
});

test('"yes" creates on the requester\'s paired account, quoting the tweet', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  const key = state.pending[pid].key;
  await handleMention(state, mention('1', '@AskManifold yes', reply(pid)), [], USERS);
  assert.equal(created.length, 1);
  assert.equal(created[0].apiKey, 'key-test');
  assert.equal(created[0].key, key);
  assert.equal(created[0].source.text, 'X will happen by the end of 2027');
  assert.match(posted.at(-1).text, /^Market's up: /);
  assert.equal(state.pending[pid], undefined);
});

test('another allowed account cannot answer someone else\'s proposal', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  await handleMention(state, mention('3', '@AskManifold yes', reply(pid)), [], USERS);
  assert.equal(created.length, 0); assert.equal(posted.length, 1); assert.ok(state.pending[pid]);
});

test('a bare tag under a proposal is ignored', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  await handleMention(state, mention('1', '@AskManifold', reply(pid)), [], USERS);
  assert.equal(posted.length, 1); assert.equal(drafts.length, 1);
});

test('a change request redrafts with the conversation so far', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  await handleMention(state, mention('1', '@AskManifold make it end of 2028', reply(pid)), [], USERS);
  assert.equal(drafts.length, 2);
  assert.equal(drafts[1].history.length, 1);
  assert.equal(drafts[1].history[0].author, 'make it end of 2028');
  assert.equal(state.pending[pid], undefined);
  assert.ok(state.pending[posted.at(-1).id]);
});

test('a quoted tweet in a reply is read as part of it', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  const quoted = { id: 'q1', author_id: '9', text: 'more context: next month', created_at: '2026-11-26T12:00:00Z' };
  await handleMention(state, mention('1', '@AskManifold see this', [...reply(pid), { type: 'quoted', id: 'q1' }]), [quoted], USERS);
  assert.match(drafts[1].history[0].author, /Quoted tweet by @elonmusk, posted 2026-11-26: "more context: next month"/);
});

test('"no" scraps it; a reply under "Scrapped it." brings it back unchanged; then "yes" creates', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  await handleMention(state, mention('1', '@AskManifold no', reply(pid)), [], USERS);
  const scrapId = posted.at(-1).id;
  assert.match(posted.at(-1).text, /^Scrapped it\. Changed your mind\?/);
  await handleMention(state, mention('1', '@AskManifold wait, I want this one', reply(scrapId)), [], USERS);
  assert.match(posted.at(-1).text, /^Here it is again\.\n\nProposed: /);
  assert.equal(drafts.length, 1, 'no redraft');
  const againId = posted.at(-1).id;
  await handleMention(state, mention('1', '@AskManifold yes', reply(againId)), [], USERS);
  assert.equal(created.length, 1);
});

test('"no" under "Scrapped it." leaves it scrapped, silently', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  await handleMention(state, mention('1', '@AskManifold no', reply(pid)), [], USERS);
  const n = posted.length;
  await handleMention(state, mention('1', '@AskManifold no', reply(posted.at(-1).id)), [], USERS);
  assert.equal(posted.length, n);
});

test('if creating fails, the proposal stays open and a retry uses the same key', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  const key = state.pending[pid].key;
  failCreate = true;
  await assert.rejects(handleMention(state, mention('1', '@AskManifold yes', reply(pid)), [], USERS),
    e => /Couldn.t create the market. Manifold had a hiccup/.test(e.tellThem) && !/oops/.test(e.tellThem) && /Reply "yes" to try again/.test(e.tellThem));
  assert.ok(state.pending[pid], 'proposal kept');
  failCreate = false;
  await handleMention(state, mention('1', '@AskManifold yes', reply(pid)), [], USERS);
  assert.equal(created[0].key, key);
});

test('daily limits stop drafting and creating, with a message', async () => {
  const state = freshState();
  state.today = { day: new Date().toISOString().slice(0, 10), drafts: 5, markets: 0 };
  await assert.rejects(handleMention(state, mention('1', '@AskManifold', [{ type: 'replied_to', id: 's1' }]), [SOURCE], USERS),
    e => /today's limit for drafts/.test(e.tellThem));
  assert.equal(drafts.length, 0);
  state.today.drafts = 0; state.today.markets = 2;
  const pid = await startConversation(state);
  await assert.rejects(handleMention(state, mention('1', '@AskManifold yes', reply(pid)), [], USERS),
    e => /today's limit for new markets/.test(e.tellThem));
  assert.equal(created.length, 0); assert.ok(state.pending[pid]);
});

test('a tag with no tweet above uses the tag itself as the prediction', async () => {
  const state = freshState();
  await handleMention(state, mention('1', '@AskManifold BTC above 150k by the end of 2027'), [], USERS);
  assert.equal(drafts[0].text, 'BTC above 150k by the end of 2027');
  assert.equal(drafts[0].who.author, 'TestManifold');
});

test('a reply under one of the bot\'s own finished tweets is ignored', async () => {
  const state = freshState();
  deps.botId = '7';
  const botTweet = { id: 'b1', author_id: '7', text: "Market's up: https://dev.manifold.markets/x", created_at: '2026-12-06T20:00:00Z' };
  await handleMention(state, mention('1', '@AskManifold thanks!', reply('b1')), [botTweet], USERS);
  assert.equal(posted.length, 0); assert.equal(drafts.length, 0);
  deps.botId = null;
});

test('a tweet that can\'t be seen (deleted or locked) gets a clear reply, no draft', async () => {
  const state = freshState();
  await handleMention(state, mention('1', '@AskManifold', [{ type: 'replied_to', id: 'gone' }]), [], USERS);
  assert.equal(drafts.length, 0);
  assert.match(posted[0].text, /^I can't see that tweet/);
});

test('an image-only tweet with no note gets a clear reply; with a note it drafts', async () => {
  const state = freshState();
  const img = { id: 'img', author_id: '9', text: 'https://t.co/abc123', created_at: '2026-12-01T12:00:00Z' };
  await handleMention(state, mention('1', '@AskManifold', [{ type: 'replied_to', id: 'img' }]), [img], USERS);
  assert.equal(drafts.length, 0);
  assert.match(posted[0].text, /no text I can read/);
  await handleMention(state, mention('1', '@AskManifold the chart says BTC hits 200k by the end of 2027', [{ type: 'replied_to', id: 'img' }]), [img], USERS);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].who.requestNote, 'the chart says BTC hits 200k by the end of 2027');
});

test('a bare tag with nothing above it does nothing', async () => {
  const state = freshState();
  await handleMention(state, mention('1', '@AskManifold'), [], USERS);
  assert.equal(posted.length, 0); assert.equal(drafts.length, 0);
});

test('handles inside the prediction are kept; reply prefixes and the bot\'s handle are removed', async () => {
  const state = freshState();
  const t = { id: 'h1', author_id: '9', text: '@someone @other Tesla will outsell @Ford in 2027, mark my words @AskManifold', created_at: '2026-12-01T12:00:00Z' };
  await handleMention(state, mention('1', '@elonmusk @AskManifold', [{ type: 'replied_to', id: 'h1' }]), [t], USERS);
  assert.equal(drafts[0].text, 'Tesla will outsell @Ford in 2027, mark my words');
  assert.equal(drafts[0].who.requestNote, '');
});

test('a reply under a forgotten proposal says it lost track; a thank-you under "Market\'s up" is ignored', async () => {
  const state = freshState();
  deps.botId = '7';
  const oldProposal = { id: 'p-old', author_id: '7', text: 'Proposed: Will X?', created_at: '2026-11-01T12:00:00Z' };
  await handleMention(state, mention('1', '@AskManifold yes', reply('p-old')), [oldProposal], USERS);
  assert.match(posted.at(-1).text, /^I've lost track of this conversation/);
  assert.equal(created.length, 0); assert.equal(drafts.length, 0);
  const done = { id: 'up', author_id: '7', text: "Market's up: https://x", created_at: '2026-12-01T12:00:00Z' };
  const n = posted.length;
  await handleMention(state, mention('1', '@AskManifold thank you!', reply('up')), [done], USERS);
  assert.equal(posted.length, n);
  deps.botId = null;
});

test('if posting the market link fails, the proposal stays so a retry returns the same market', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  const realReplyFake = deps.reply;
  deps.reply = async (text) => { if (text.startsWith("Market's up")) throw new Error('X 503'); return realReplyFake(text); };
  await assert.rejects(handleMention(state, mention('1', '@AskManifold yes', reply(pid)), [], USERS));
  assert.ok(state.pending[pid], 'kept for the retry');
  deps.reply = realReplyFake;
  await handleMention(state, mention('1', '@AskManifold yes', reply(pid)), [], USERS);
  assert.equal(created.length, 2);
  assert.equal(created[0].key, created[1].key, 'same idempotency key, so Manifold returns the first market');
  assert.equal(state.pending[pid], undefined);
});

test('"yes please" creates; "yes but make it 2028" redrafts', async () => {
  const state = freshState();
  const pid = await startConversation(state);
  await handleMention(state, mention('1', '@AskManifold yes but make it 2028', reply(pid)), [], USERS);
  assert.equal(created.length, 0); assert.equal(drafts.length, 2);
  await handleMention(state, mention('1', '@AskManifold yes please', reply(posted.at(-1).id)), [], USERS);
  assert.equal(created.length, 1);
});
