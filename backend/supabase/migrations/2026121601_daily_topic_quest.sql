-- One immutable selection per Pacific day, including days with no eligible topic.
create table if not exists
  daily_quest_topics (
    period_start bigint primary key,
    slug text,
    group_id text,
    check ((slug is null) = (group_id is null))
  );

-- Inserted in the same transaction as the bank credit. No edits to historical txns.
create table if not exists
  daily_topic_claims (
    user_id text not null,
    period_start bigint not null references daily_quest_topics (period_start),
    primary key (user_id, period_start)
  );

alter table daily_quest_topics enable row level security;

alter table daily_topic_claims enable row level security;
