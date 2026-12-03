-- Answers held for a market creator's approval; see
-- migrations/2026120401_pending_answers.sql.
create table if not exists
  pending_answers (
    id bigint primary key generated always as identity,
    contract_id text not null references contracts (id),
    user_id text not null,
    text text not null,
    created_time timestamptz not null default now(),
    max_cost numeric not null,
    auto_approve_time timestamptz,
    status text not null default 'pending' constraint pending_answers_status_check check (
      status in (
        'pending',
        'approved',
        'denied',
        'withdrawn',
        'failed'
      )
    ),
    reviewed_time timestamptz,
    reviewer_id text,
    answer_id text,
    failure_reason text
  );

-- Row Level Security
alter table pending_answers enable row level security;

-- Indexes
create index if not exists pending_answers_contract_pending on pending_answers (contract_id, created_time)
where
  status = 'pending';

create index if not exists pending_answers_auto_approve on pending_answers (auto_approve_time)
where
  status = 'pending'
  and auto_approve_time is not null;
