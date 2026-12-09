-- NULL leaves this budget uncapped. Existing limits, including zero, keep their value.
alter table public.sports_creation_settings
alter column ante_cap
drop not null;
