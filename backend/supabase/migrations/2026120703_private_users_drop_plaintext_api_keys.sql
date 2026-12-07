-- Run after the API that reads user_api_keys is deployed (see 2026120702).
-- Removes the plaintext API keys from private_users.
begin;

-- Keys the old API wrote after 2026120702 ran: hash them too, so they keep
-- working. The new API removes the plaintext copy whenever it makes a
-- personal key, so a key left here is always the owner's current one.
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
on conflict (user_id, label) do
update
set
  key_hash = excluded.key_hash,
  created_time = now()
where
  user_api_keys.key_hash <> excluded.key_hash;

update private_users
set
  data = data - 'apiKey'
where
  data ? 'apiKey';

drop index if exists private_users_data_api_key;

commit;
