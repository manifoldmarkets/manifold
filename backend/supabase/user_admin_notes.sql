-- The table existing tells the API that admin notes live here and no longer
-- under users.data. Migrations 2026120902_user_admin_notes.sql and
-- 2026120903_user_admin_note_constraints.sql move the notes, then add the
-- foreign key. A database built from these files has no notes to move.
create table if not exists
  user_admin_notes (
    user_id text primary key references users (id) on delete cascade,
    verification_flag_reason text,
    previous_bonus_eligibility text,
    created_time timestamptz not null default now(),
    updated_time timestamptz not null default now()
  );

-- Backend only: no policies, and no grants for the public REST roles.
alter table user_admin_notes enable row level security;

revoke all on table user_admin_notes
from
  anon,
  authenticated;
