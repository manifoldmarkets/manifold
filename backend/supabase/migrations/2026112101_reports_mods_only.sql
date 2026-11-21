-- User reports and mod reports are read by mods and admins only, through the
-- API (get-user-reports, get-mod-reports), which checks the caller.
--
-- The backend connects as postgres or with the service role, and both bypass
-- RLS. So a table with RLS on and no select policy is readable by the backend
-- and closed to browser (anon key) clients, which is what both tables need:
-- nothing in web/ or mani/ reads either table directly any more.
--
-- Apply this AFTER the API and web deploys that move the report pages to
-- get-user-reports. Before that, the pages still read reports from the browser.
--
-- Every statement is safe to run twice, and safe on a database where
-- 2026030901_rls_reports_kyc_audit_events.sql was never applied.

-- 1. reports: any signed-in user could read every report, including who filed
--    it and their description.
alter table reports enable row level security;

drop policy if exists "authenticated read" on reports;

-- The "own insert" policy from 2026030901 is left as it is.

-- 2. mod_reports: no migration ever turned RLS on for it.
alter table mod_reports enable row level security;
