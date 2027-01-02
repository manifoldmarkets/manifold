-- After 2026120902_user_admin_notes.sql moves the notes, add their foreign
-- key and reject writes that put either note key back under users.data.
--
-- What it is for: an instance of the old API still serving after the move,
-- or any later mistake. Without this such a write succeeds, quietly, and the
-- note is public again. With it the write fails and the admin sees an error.
--
-- Run it after the move, never before (until the move the API keeps the
-- notes in those keys). It is separate from the move because it alters the
-- users table, which every bet touches:
--
--   - Adding the foreign key and the check needs a brief lock on users.
--     Both are added "not valid" so nothing is scanned under that lock.
--     If the lock takes more than 3 seconds, this gives up rather than
--     queue behind a long transaction. Run this file again if it times out.
--   - Validation runs after commit and allows balance writes. For the
--     foreign key, only the small notes table has references to check
--     against users. The check constraint reads every user row and fails
--     if any still carries a key. In that case, run the move again.
--
-- Safe to run again.
begin;

set
  local lock_timeout = '3s';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'users_no_admin_note_keys'
      and conrelid = 'public.users'::regclass
  ) then
    alter table users
      add constraint users_no_admin_note_keys check (
        not (
          data ?| array['verificationFlagReason', 'previousBonusEligibility']
        )
      ) not valid;
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conname = 'user_admin_notes_user_id_fkey'
      and conrelid = 'public.user_admin_notes'::regclass
  ) then
    alter table user_admin_notes
      add constraint user_admin_notes_user_id_fkey
      foreign key (user_id) references users (id) on delete cascade not valid;
  end if;
end $$;

commit;

alter table users validate constraint users_no_admin_note_keys;

alter table user_admin_notes validate constraint user_admin_notes_user_id_fkey;
