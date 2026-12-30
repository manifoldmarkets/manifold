-- Email tests that have been stopped early. The weekly trending email job
-- reads this before every batch, so adding a row stops a test within two
-- minutes, without a deploy, and everyone still waiting gets the current email:
--
--   insert into email_test_stops (test, reason) values ('<test name>', '<why>');
--
-- No test runs until this table exists. Idempotent.
begin;

set
  local lock_timeout = '5s';

create table if not exists
  email_test_stops (
    test text primary key,
    reason text not null,
    stopped_time timestamptz not null default now()
  );

-- Only the backend's direct client reads or writes it.
alter table email_test_stops enable row level security;

revoke all on table email_test_stops
from
  anon,
  authenticated;

commit;
