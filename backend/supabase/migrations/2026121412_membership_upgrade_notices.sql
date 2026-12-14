begin;

set local lock_timeout = '5s';

-- A start can outlive the paid plan, and checkout can re-bank or apply the
-- remainder. Keep the first upgrade on the grant across those transitions.
alter table membership_grants
add column if not exists upgraded_time timestamptz,
add column if not exists upgraded_from text check (upgraded_from in ('basic', 'plus', 'premium'));

create index if not exists membership_grants_upgraded_user_time
on membership_grants (user_id, upgraded_time) where upgraded_time is not null;

create or replace view pending_membership_upgrades
with (security_invoker = true) as
select g.user_id, g.id::text as id, 'sub-upgraded-' || g.id as notice_key,
  g.tier, g.upgraded_time
from membership_grants g
where g.upgraded_time is not null
  and not exists (
    select 1 from membership_notice_deliveries d
    where d.notice_key = 'sub-upgraded-' || g.id
  );

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on pending_membership_upgrades from %I', r);
    end if;
  end loop;
end
$$;

commit;
