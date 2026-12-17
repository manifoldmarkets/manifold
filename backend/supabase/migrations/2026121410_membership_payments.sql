begin;

set
  local lock_timeout = '5s';

alter table membership_grants
add column if not exists granted_ms bigint,
add column if not exists applied_time timestamptz,
add column if not exists applied_tier text,
add column if not exists applied_ms bigint,
add column if not exists applied_from timestamptz,
add column if not exists applied_to timestamptz;

update membership_grants
set
  granted_ms = duration_ms
where
  granted_ms is null;

-- Older grant writers omit granted_ms. A later cleanup migration can drop
-- this trigger and function once every API and scheduler has been upgraded.
create or replace function set_membership_granted_ms()
returns trigger language plpgsql as $$
begin
  new.granted_ms := coalesce(new.granted_ms, new.duration_ms);
  return new;
end
$$;

drop trigger if exists membership_grants_default_granted_ms on membership_grants;

create trigger membership_grants_default_granted_ms
before insert on membership_grants
for each row execute function set_membership_granted_ms();

alter table membership_grants
alter column granted_ms
set not null;

alter table membership_grants
drop constraint if exists membership_grants_status_check,
drop constraint if exists membership_grants_check,
drop constraint if exists membership_grants_application;

alter table membership_grants
add constraint membership_grants_status_check check (
  status in ('banked', 'active', 'used', 'revoked', 'applied')
),
add constraint membership_grants_check check (
  duration_ms > 0
  or status = 'used'
),
add constraint membership_grants_application check (
  case
    when status = 'applied' then applied_time is not null
    and applied_tier is not null
    and applied_tier in ('basic', 'plus', 'premium')
    and applied_ms is not null
    and applied_ms > 0
    and applied_from is not null
    and applied_to is not null
    and applied_to = applied_from + applied_ms * interval '1 millisecond'
    else applied_time is null
    and applied_tier is null
    and applied_ms is null
    and applied_from is null
    and applied_to is null
  end
);

create index if not exists membership_grants_applied_user_time on membership_grants (user_id, applied_time desc)
where
  status = 'applied';

-- Missing delivery keys are durable pending work, even after trophy settlement.
create or replace view pending_membership_extensions
with (security_invoker = true) as
select
  g.user_id, 'sub-extended-' || g.id as notice_key, g.tier, g.duration_ms,
  g.applied_ms, g.applied_tier, g.applied_time, g.applied_to
from membership_grants g
where g.status = 'applied'
  and not exists (
    select 1 from membership_notice_deliveries d
    where d.notice_key = 'sub-extended-' || g.id
  );

-- Keep the existing reward invariants and accept the new settlement outcome.
alter table user_trophy_rewards
drop constraint if exists user_trophy_rewards_membership;

alter table user_trophy_rewards
add constraint user_trophy_rewards_membership check (
  membership_status in ('none', 'pending', 'granted', 'skipped')
  and (
    membership_tier is null
    or membership_tier in ('basic', 'plus', 'premium')
  )
  and (
    membership_status = 'none'
    or coalesce(membership_days, 0) > 0
  )
  and (
    membership_status <> 'none'
    or (
      membership_tier is null
      and membership_days is null
    )
  )
  and (
    membership_status not in ('pending', 'granted')
    or membership_tier is not null
  )
  and (membership_status = 'granted') = (membership_outcome is not null)
  and (
    membership_status <> 'granted'
    or (
      coalesce(membership_granted_ms, -1) >= 0
      and membership_settled_time is not null
    )
  )
  and membership_attempts >= 0
  and (
    membership_outcome is null
    or membership_outcome in (
      'started',
      'banked',
      'applied',
      'capped',
      'duplicate'
    )
  )
);

-- Acquire the users FK lock only after validating existing grants and rewards.
create table if not exists
  membership_payments (
    id integer generated always as identity primary key,
    user_id text not null references users (id) on delete cascade,
    rail text not null check (rail in ('mana', 'stripe')),
    tier text not null check (tier in ('basic', 'plus', 'premium')),
    kind text not null check (kind in ('start', 'renewal', 'change')),
    amount_mana int,
    amount_cents int check (amount_cents > 0),
    period_start timestamptz not null,
    period_end timestamptz not null check (period_end > period_start),
    external_id text not null unique,
    status text not null default 'paid' check (status in ('paid', 'refunded', 'disputed')),
    created_time timestamptz not null default now(),
    check ((rail = 'mana') = (amount_mana is not null)),
    check ((rail = 'stripe') = (amount_cents is not null))
  );

create index if not exists membership_payments_user_end on membership_payments (user_id, period_end);

-- A fully credited tier change starts coverage without a debit.
alter table membership_payments
drop constraint if exists membership_payments_amount_mana_check,
add constraint membership_payments_amount_mana_check check (
  amount_mana > 0 or (amount_mana = 0 and kind = 'change')
);

alter table membership_payments enable row level security;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on membership_payments, pending_membership_extensions from %I', r);
      execute format('revoke all on sequence membership_payments_id_seq from %I', r);
    end if;
  end loop;
end
$$;

commit;
