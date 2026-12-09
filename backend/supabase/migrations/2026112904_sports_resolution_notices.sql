-- The foreign key briefly locks contracts. Fail fast rather than queue writes.
set lock_timeout = '5s';

-- Durable post-payout work. The public correction comment supplies the stable
-- delivery key. Browser, email and push use the native notification preferences.
create table if not exists
  public.sports_resolution_notices (
    comment_id text primary key,
    contract_id text not null references public.contracts (id) on delete cascade,
    created_time timestamptz not null default now(),
    claim_id uuid,
    claimed_until timestamptz,
    payload jsonb not null
  );

create index if not exists sports_resolution_notices_contract_idx on public.sports_resolution_notices (contract_id, created_time, comment_id);

alter table public.sports_resolution_notices enable row level security;

revoke all on public.sports_resolution_notices
from
  public,
  anon,
  authenticated;

grant
select
,
  insert,
update,
delete on public.sports_resolution_notices to service_role;

reset lock_timeout;
