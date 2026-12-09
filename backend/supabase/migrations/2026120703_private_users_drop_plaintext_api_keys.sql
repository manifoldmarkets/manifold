-- Run after the API that reads user_api_keys is deployed everywhere (see
-- 2026120702). Until then, its triggers keep user_api_keys in step with any
-- plaintext key the old API writes, so nothing here needs re-hashing.
begin;

set
  local lock_timeout = '5s';

drop trigger if exists private_users_sync_legacy_api_key_insert on private_users;

drop trigger if exists private_users_sync_legacy_api_key_update on private_users;

drop function if exists sync_legacy_api_key ();

-- Remove the plaintext keys.
update private_users
set
  data = data - 'apiKey'
where
  data ? 'apiKey';

drop index if exists private_users_data_api_key;

-- Discord links made by the old API hold a copy of the owner's personal key.
-- Keep only links whose key is the account's current Discord key; the owners
-- of the rest link Discord again.
delete from discord_users d
where
  not exists (
    select
      1
    from
      user_api_keys k
    where
      k.user_id = d.user_id
      and k.label = 'discord'
      and k.key_hash = encode(sha256(convert_to(d.api_key, 'UTF8')), 'hex')
  );

-- And the reverse: a Discord key with no link (one an old API instance
-- overwrote during the switch) stops working.
delete from user_api_keys k
where
  k.label = 'discord'
  and not exists (
    select
      1
    from
      discord_users d
    where
      d.user_id = k.user_id
      and k.key_hash = encode(sha256(convert_to(d.api_key, 'UTF8')), 'hex')
  );

commit;
