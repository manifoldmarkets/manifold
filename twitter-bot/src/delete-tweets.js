// Deletes every post (tweets, replies, quote posts; undoes reposts) on one X account.
// Runs as a Cloud Run job, because only the bot's service account can read the X keys.
// Start it with delete-tweets.sh in Cloud Shell; that script sets these:
//   DELETE_MODE=bot   -> @AskManifold, with the bot's own keys
//   DELETE_MODE=link  -> prints a sign-in link for another account (logged as DELETE_LINK)
//   DELETE_MODE=pin   -> signs in with DELETE_TOKEN, DELETE_TOKEN_SECRET and DELETE_PIN
//   DELETE_CONFIRM    -> the account name you typed; nothing is deleted unless it matches
// Safe to run again: it lists what's left and carries on.
import { TwitterApi } from 'twitter-api-v2';

const env = process.env;
const appKeys = { appKey: env.X_API_KEY, appSecret: env.X_API_SECRET };
const out = (message, extra = {}) => console.log(JSON.stringify({ message, ...extra }));

let client;
if (env.DELETE_MODE === 'link') {
  const link = await new TwitterApi(appKeys).generateAuthLink('oob');
  out('DELETE_LINK', { url: link.url, token: link.oauth_token, secret: link.oauth_token_secret });
  process.exit(0);
} else if (env.DELETE_MODE === 'bot') {
  client = new TwitterApi({ ...appKeys, accessToken: env.X_ACCESS_TOKEN, accessSecret: env.X_ACCESS_SECRET });
} else if (env.DELETE_MODE === 'pin') {
  const temp = new TwitterApi({ ...appKeys, accessToken: env.DELETE_TOKEN, accessSecret: env.DELETE_TOKEN_SECRET });
  client = (await temp.login(env.DELETE_PIN)).client;
} else {
  out('DELETE_DONE', { summary: `Unknown DELETE_MODE "${env.DELETE_MODE}". Nothing deleted.` });
  process.exit(1);
}

const me = (await client.v2.me()).data;
const wanted = (env.DELETE_CONFIRM ?? '').trim().replace(/^@/, '').toLowerCase();
if (wanted !== me.username.toLowerCase()) {
  out('DELETE_DONE', { summary: `Signed in as @${me.username}, but you typed "${env.DELETE_CONFIRM}". Nothing deleted.` });
  process.exit(0);
}

const tl = await client.v2.userTimeline(me.id, { max_results: 100, 'tweet.fields': ['referenced_tweets'] });
await tl.fetchLast(3200);
const posts = tl.tweets;
console.log(`@${me.username} has ${posts.length} posts. Deleting...`);

const sleep = ms => new Promise(r => setTimeout(r, ms));
let done = 0, failed = 0;
for (const p of posts) {
  const repost = p.referenced_tweets?.find(r => r.type === 'retweeted');
  for (;;) {
    try {
      if (repost) await client.v2.unretweet(me.id, repost.id);
      else await client.v2.deleteTweet(p.id);
      done++;
      if (done % 25 === 0) console.log(`Deleted ${done}/${posts.length}`);
      break;
    } catch (e) {
      if (e.code === 429) {
        const wait = Math.max(5000, (e.rateLimit?.reset ?? Date.now() / 1000 + 60) * 1000 - Date.now() + 2000);
        console.log(`Deleted ${done}/${posts.length}. X's limit reached, waiting ${Math.ceil(wait / 60000)} min.`);
        await sleep(wait);
        continue;
      }
      if (e.code === 404) { done++; break; } // already gone
      failed++;
      console.error(`Couldn't delete ${p.id}: ${e.message}`);
      break;
    }
  }
}
out('DELETE_DONE', { summary: `Deleted ${done} of ${posts.length} posts from @${me.username}${failed ? ` (${failed} failed; run it again to retry)` : ''}.` });
