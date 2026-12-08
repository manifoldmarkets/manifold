// Deletes every post (tweets, replies, quote posts; undoes reposts) on one X account.
//   node src/delete-tweets.js bot    -> @AskManifold, using the bot's own keys
//   node src/delete-tweets.js other  -> any other account: sign in via a link and paste the PIN
// Run it through delete-tweets.sh, which loads the keys from Secret Manager.
// Safe to run again: it lists what's left and carries on.
import { TwitterApi } from 'twitter-api-v2';
import readline from 'node:readline/promises';

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const appKeys = { appKey: process.env.X_API_KEY, appSecret: process.env.X_API_SECRET };
const which = process.argv[2];

let client;
if (which === 'bot') {
  client = new TwitterApi({ ...appKeys, accessToken: process.env.X_ACCESS_TOKEN, accessSecret: process.env.X_ACCESS_SECRET });
} else if (which === 'other') {
  const link = await new TwitterApi(appKeys).generateAuthLink('oob');
  console.log('\nOpen this link in a browser signed into X as the account to empty, click Authorize,');
  console.log('then come back and paste the number X shows you.\n');
  console.log(link.url + '\n');
  const pin = (await rl.question('PIN: ')).trim();
  const temp = new TwitterApi({ ...appKeys, accessToken: link.oauth_token, accessSecret: link.oauth_token_secret });
  client = (await temp.login(pin)).client;
} else {
  console.log('Usage: bash delete-tweets.sh bot   or   bash delete-tweets.sh other');
  process.exit(1);
}

const me = (await client.v2.me()).data;
const tl = await client.v2.userTimeline(me.id, { max_results: 100, 'tweet.fields': ['referenced_tweets', 'created_at'] });
await tl.fetchLast(3200);
const posts = tl.tweets;
console.log(`\n@${me.username} has ${posts.length} posts.`);
if (!posts.length) process.exit(0);
const typed = (await rl.question(`Type ${me.username} to delete all of them (anything else cancels): `)).trim().replace(/^@/, '');
rl.close();
if (typed.toLowerCase() !== me.username.toLowerCase()) { console.log('Cancelled. Nothing deleted.'); process.exit(0); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
let done = 0;
for (const p of posts) {
  const repost = p.referenced_tweets?.find(r => r.type === 'retweeted');
  for (;;) {
    try {
      if (repost) await client.v2.unretweet(me.id, repost.id);
      else await client.v2.deleteTweet(p.id);
      done++;
      process.stdout.write(`\rDeleted ${done}/${posts.length}`);
      break;
    } catch (e) {
      if (e.code === 429) {
        const wait = Math.max(5000, (e.rateLimit?.reset ?? Date.now() / 1000 + 60) * 1000 - Date.now() + 2000);
        process.stdout.write(`\rDeleted ${done}/${posts.length}. X's limit reached, waiting ${Math.ceil(wait / 60000)} min (leave this open)...`);
        await sleep(wait);
        continue;
      }
      if (e.code === 404) { done++; break; } // already gone
      console.error(`\nCouldn't delete ${p.id}: ${e.message}`);
      break;
    }
  }
}
console.log(`\nDone: ${done} of ${posts.length} removed from @${me.username}.`);
