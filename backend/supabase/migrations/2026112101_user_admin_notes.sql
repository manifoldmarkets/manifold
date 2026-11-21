-- Admin-only notes about a user: why an admin flagged them for verification,
-- and the bonus eligibility they had before the flag (restored when the flag
-- is cleared). Both used to sit under users.data, which anyone can read.
--
-- Step 1 of 2. Apply BEFORE deploying the API that reads and writes this
-- table. It changes nothing for the API that is live now. Safe to re-run.
-- Step 2 (2026112102_user_admin_notes_move_legacy.sql) runs AFTER that deploy.
create table if not exists
  user_admin_notes (
    user_id text primary key references users (id) on delete cascade,
    verification_flag_reason text,
    previous_bonus_eligibility text check (
      previous_bonus_eligibility in (
        'verified',
        'grandfathered',
        'eligible',
        'ineligible'
      )
    ),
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
