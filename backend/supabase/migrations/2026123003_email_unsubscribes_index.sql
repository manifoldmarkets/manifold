-- Finds recent email unsubscribes without reading all of audit_events, which
-- has no index on time. Read by the email report and, during a test, before
-- every batch of the weekly trending email.
--
-- Run on its own, as an autocommit statement: a concurrent build can't run
-- inside a transaction. It reads the whole table once, so pick a quiet hour.
create index concurrently if not exists audit_events_email_unsubscribes on audit_events (created_time)
where
  name = 'unsubscribe from emails';
