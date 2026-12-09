-- After 2026112101_user_admin_notes.sql has moved the admin notes out of
-- users.data, this makes the database refuse to put them back: no write may
-- leave verificationFlagReason or previousBonusEligibility under users.data,
-- a row anyone can read.
--
-- What it is for: an instance of the old API still serving after the move,
-- or any later mistake. Without this such a write succeeds, quietly, and the
-- note is public again. With it the write fails and the admin sees an error.
--
-- Run it after the move, never before (until the move the API keeps the
-- notes in those keys). It is separate from the move because it alters the
-- users table, which every bet touches:
--
--   - Adding the constraint needs a brief exclusive lock on users. It is
--     added "not valid", so nothing is scanned under that lock, and it gives
--     up after 3 seconds rather than queue behind a long transaction and
--     hold everything else up. If it times out, run this file again.
--   - Validating it afterwards reads every row once without blocking reads
--     or writes. It fails, changing nothing, if any row still carries a key:
--     run the count at the end of the move, and the move again.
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
end $$;

commit;

alter table users validate constraint users_no_admin_note_keys;
