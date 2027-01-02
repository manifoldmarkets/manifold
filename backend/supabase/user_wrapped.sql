-- Credentials and access stay on the backend. No client RLS policies.
-- A failed first attempt stores only retry metadata until it succeeds.
create table if not exists public.user_wrapped (
  user_id text not null references public.users(id) on delete cascade,
  year int not null,
  version int not null,
  stats jsonb,
  state jsonb,
  computed_through timestamptz,
  computed_at timestamptz,
  failures int not null default 0,
  retry_after timestamptz,
  primary key (user_id, year),
  check (num_nonnulls(stats, state, computed_through, computed_at) in (0, 4))
);

alter table public.user_wrapped enable row level security;
