-- Admin-only notes about a user: why an admin flagged them for verification,
-- and the bonus eligibility they had before the flag (restored when the flag
-- is cleared). Both sit under users.data, which anyone can read. This moves
-- them into user_admin_notes, which only the backend can read.
--
-- WHEN TO RUN IT
--
--   1. Deploy the API that knows about this table, and wait until every
--      instance is on it (the deploy is rolling: old and new serve together
--      for a while). That API keeps reading and writing the two keys under
--      users.data, exactly as the old one does, for as long as this table
--      does not exist, so the two versions agree with each other.
--   2. Then run this file, once. The table appearing is the switch: from the
--      commit below every instance reads and writes the table only.
--
-- Never run it while an instance of the old API is still serving. Old code
-- knows only the keys under users.data: after this it would find none (so
-- "clear flag" restores nothing) and would write new ones where anyone can
-- read them. 2026112102_users_reject_admin_note_keys.sql makes that
-- impossible afterwards and is worth applying.
--
-- WHAT IT DOES, in one transaction
--
--   - Takes the advisory lock that every note transaction in the API holds
--     in shared mode (USER_ADMIN_NOTES_LOCK_KEY in
--     backend/shared/src/supabase/user-admin-notes.ts). So it waits for the
--     note transactions in flight, and none can start until it has
--     committed: no note is written on one side of the move and read on the
--     other.
--   - Creates the table with row level security on, no policy, and no grants
--     for the public roles.
--   - Copies every user's two values as they are stored (an empty reason
--     stays an empty reason; a value that is not one of the expected states
--     is kept as it is, not dropped) and removes the two keys from
--     users.data, for exactly the rows it copied.
--
-- Size: one pass over users, writing only the rows that carry a key (users
-- an admin has flagged: 1 of 1,286 on dev; prod not counted). It locks those
-- user rows first and the note rows second, the same order the API uses. No
-- trigger on users is defined in this repository. To see the count first:
--   select count(*) from users
--   where data ? 'verificationFlagReason' or data ? 'previousBonusEligibility';
--
-- Safe to run again: with no keys left it changes nothing. If keys have come
-- back (an old instance wrote after the move) for a user who has no row, it
-- moves them; for a user who already has a row it stops and changes nothing,
-- because it cannot know which of the two is current.
begin;

select
  pg_advisory_xact_lock(721600901);

create table if not exists
  user_admin_notes (
    user_id text primary key references users (id) on delete cascade,
    verification_flag_reason text,
    previous_bonus_eligibility text,
    created_time timestamptz not null default now(),
    updated_time timestamptz not null default now()
  );

-- Backend only: reads and writes go through admin-gated API endpoints, which
-- use the direct connection. Row level security with no policy denies the
-- anon and authenticated roles; their table grants are removed as well, so a
-- policy added by mistake later cannot open the table on its own.
alter table user_admin_notes enable row level security;

revoke all on table user_admin_notes
from
  anon,
  authenticated;

do $$
declare
  both_places text;
begin
  select string_agg(id, ', ' order by id)
  into both_places
  from (
    select u.id
    from users u
    join user_admin_notes n on n.user_id = u.id
    where u.data ? 'verificationFlagReason'
      or u.data ? 'previousBonusEligibility'
    order by u.id
    limit 20
  ) t;

  if both_places is not null then
    raise exception
      'user_admin_notes: these users have a note row and also note keys under users.data, so an old API instance has written since the move: %. Nothing was changed. Decide which is current for each, fix it by hand, and run this again.',
      both_places;
  end if;
end $$;

with
  legacy as (
    select
      id,
      data ->> 'verificationFlagReason' as verification_flag_reason,
      data ->> 'previousBonusEligibility' as previous_bonus_eligibility
    from
      users
    where
      data ? 'verificationFlagReason'
      or data ? 'previousBonusEligibility'
    for update
  ),
  copied as (
    insert into
      user_admin_notes (
        user_id,
        verification_flag_reason,
        previous_bonus_eligibility
      )
    select
      id,
      verification_flag_reason,
      previous_bonus_eligibility
    from
      legacy
    where
      -- A key holding JSON null is no value. An empty string is one.
      verification_flag_reason is not null
      or previous_bonus_eligibility is not null
    returning
      user_id
  )
update users
set
  data = users.data - 'verificationFlagReason' - 'previousBonusEligibility'
from
  legacy
where
  users.id = legacy.id;

commit;

-- Afterwards this must return 0:
--   select count(*) from users
--   where data ? 'verificationFlagReason' or data ? 'previousBonusEligibility';
