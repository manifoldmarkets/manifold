# Onboarding v3

Start with the [rollout plan and QA checklist](onboarding-v3/plan.md).
See the [retention analysis](onboarding-v3/retention.md) and
[trophy review](onboarding-v3/trophies-review.md) for evidence.

## Compare on dev

Sign in to the development site. Open [Guide A](https://dev.manifold.markets/home?guide=a&replay=1)
or [Guide B](https://dev.manifold.markets/home?guide=b&replay=1) on Home.
Reload to replay. Dev replay uses the real account, feed, quotes, and
trade forms. It suppresses profile, welcome and tip writes. Submitting
a trade, claiming a loan and opening quests are real dev actions.

For a genuine signup, use the existing dev test-user form with
`?guide=a` or `?guide=b`. Complete onboarding once per account. Use
different accounts to compare fresh signup paths and persistence.

## Compatibility

The old four-step welcome showed a rain animation without showing the
payout. Choosing no topics still populated Home. V3 builds on #4364 and
#4437, preserves signed-out orders and keeps the original implicit creator
attribution routes. The ranked All feed and trending fallback still work
without topic follows. The first trade can suggest relevant follows.

All five switches are DEV-only. The daily quest requires the additive
`2026121601_daily_topic_quest.sql` schema before enabling either side.
The reward is for active purchases only. Passive fills on a resting
maker order do not count.
