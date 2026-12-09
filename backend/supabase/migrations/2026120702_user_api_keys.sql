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
begin;

-- Creating the triggers locks private_users against writes until commit, so
-- no key change can land between the triggers and the copy below. Give up
-- rather than queue writes behind a long wait.
set
  local lock_timeout = '5s';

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

-- Until step 3, an API instance still running the old code, or a manual
-- update, may still change a plaintext key (data.apiKey). Mirror each change
-- here, so the key that works is always the newest one, and a replaced or
-- removed key stops working.
create
or replace function sync_legacy_api_key () returns trigger language plpgsql as $$
declare
  new_key text := nullif(new.data ->> 'apiKey', '');
  old_key text;
begin
  if tg_op = 'UPDATE' then
    old_key := nullif(old.data ->> 'apiKey', '');
  end if;
  if new_key is null then
    -- Removed: revoke that key. A newer key made by the new API has a
    -- different hash and stays.
    if old_key is not null then
      delete from user_api_keys
      where user_id = new.id and label = 'personal'
      and key_hash = encode(sha256(convert_to(old_key, 'UTF8')), 'hex');
    end if;
    return new;
  end if;
  -- If another account already has this key, this fails, and so does the
  -- write that set it.
  insert into user_api_keys (key_hash, user_id, label)
  values (encode(sha256(convert_to(new_key, 'UTF8')), 'hex'), new.id, 'personal')
  on conflict (user_id, label)
  do update set key_hash = excluded.key_hash, created_time = now();
  return new;
end;
$$;

drop trigger if exists private_users_sync_legacy_api_key_insert on private_users;

create trigger private_users_sync_legacy_api_key_insert
after insert on private_users for each row when (new.data ? 'apiKey')
execute function sync_legacy_api_key ();

drop trigger if exists private_users_sync_legacy_api_key_update on private_users;

create trigger private_users_sync_legacy_api_key_update
after
update on private_users for each row when (
  new.data ->> 'apiKey' is distinct from old.data ->> 'apiKey'
)
execute function sync_legacy_api_key ();

-- Copy the keys that exist now. A key that more than one account holds is
-- left out: those accounts make a new key.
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
  and data ->> 'apiKey' in (
    select
      data ->> 'apiKey'
    from
      private_users
    where
      coalesce(data ->> 'apiKey', '') <> ''
    group by
      data ->> 'apiKey'
    having
      count(*) = 1
  )
on conflict do nothing;

commit;
