-- API keys are stored only as SHA-256 hashes, so reading the database never
-- yields a working key. A key is shown to its owner once, when it's made.
-- label: 'personal' (the owner's own key) or 'discord' (held by the Discord
-- bot), at most one of each per user.
--
-- Order:
--   1. Run this, before deploying the API that reads this table. It copies a
--      hash of each existing key, so current keys keep working.
--   2. Deploy the API, then the web.
--   3. Run 2026120703_private_users_drop_plaintext_api_keys.sql.
create table if not exists
  user_api_keys (
    key_hash text primary key not null,
    user_id text not null,
    label text not null,
    created_time timestamp with time zone not null default now(),
    constraint user_api_keys_user_id_label_key unique (user_id, label),
    constraint user_api_keys_label_check check (label in ('personal', 'discord'))
  );

-- No policies: only the API reads this table.
alter table user_api_keys enable row level security;

revoke all on table user_api_keys
from
  anon,
  authenticated;

insert into
  user_api_keys (key_hash, user_id, label)
select
  encode(
    sha256(convert_to(data ->> 'apiKey', 'UTF8')),
    'hex'
  ),
  id,
  'personal'
from
  private_users
where
  coalesce(data ->> 'apiKey', '') <> ''
on conflict do nothing;
