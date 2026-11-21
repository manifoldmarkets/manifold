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

-- Backend only: no policies, and no grants for the public REST roles.
alter table user_admin_notes enable row level security;

revoke all on table user_admin_notes
from
  anon,
  authenticated;
