-- Answers held for a market creator's approval (common/pending-answer.ts).
--
-- A multiple choice market whose creator turned answersNeedApproval on takes
-- an answer from anyone else as a row here instead of adding it. The row
-- becomes an answer, and its submitter is charged for it, when the creator or
-- a mod approves it (backend/api/src/pending-answers.ts) or when
-- auto_approve_time passes (the scheduler's auto-approve-pending-answers
-- job). Nothing is charged before then.
begin;

-- The foreign key briefly locks contracts; give up rather than queue writes
-- behind a long transaction.
set local lock_timeout = '5s';

create table if not exists
  pending_answers (
    id bigint primary key generated always as identity,
    contract_id text not null references contracts (id),
    -- Who submitted it, and who pays for the answer if it's approved.
    user_id text not null,
    text text not null,
    created_time timestamptz not null default now(),
    -- What adding an answer cost when this one was submitted: the most its
    -- submitter is charged when it's approved.
    max_cost numeric not null,
    -- When to approve it automatically if nobody has reviewed it by then.
    -- Null: it waits for a review.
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
    -- When it left 'pending', and who decided: the creator or mod who
    -- approved or denied it, or its submitter who withdrew it. A null
    -- reviewer on a reviewed row means it was automatic.
    reviewed_time timestamptz,
    reviewer_id text,
    -- The answer it became.
    answer_id text,
    -- Why its automatic approval couldn't add it.
    failure_reason text
  );

-- Read and written only by the backend's direct client (which bypasses RLS):
-- a pending answer is shown to its submitter and to whoever can review it,
-- not to the public. No policies, so REST clients can't read the table.
alter table pending_answers enable row level security;

-- A market's review queue, and a user's own pending answers on it.
create index if not exists pending_answers_contract_pending on pending_answers (contract_id, created_time)
where
  status = 'pending';

-- The auto-approve job's scan for answers whose wait has run out.
create index if not exists pending_answers_auto_approve on pending_answers (auto_approve_time)
where
  status = 'pending'
  and auto_approve_time is not null;

commit;
