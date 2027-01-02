-- A pending answer holds the submitter's mana until approval or refund.
begin;

set
  local lock_timeout = '5s';

create table
  pending_answers (
    id bigint generated always as identity primary key,
    contract_id text not null references contracts (id),
    user_id text not null references users (id),
    text text not null check (char_length(btrim(text)) between 1 and 240),
    amount numeric not null check (
      amount > 0
      and amount < 1000000000
    ),
    created_time timestamptz not null,
    expires_time timestamptz not null,
    status text not null default 'pending' check (
      status in (
        'pending',
        'approved',
        'denied',
        'withdrawn',
        'expired',
        'cancelled'
      )
    ),
    hold_txn_id text not null unique references txns (id),
    refund_txn_id text unique references txns (id),
    reviewed_time timestamptz,
    reviewer_id text,
    answer_id text unique references answers (id),
    refund_reason text check (
      refund_reason in (
        'expired',
        'market_closed',
        'market_resolved',
        'market_deleted'
      )
    ),
    check (
      expires_time = created_time + interval '168 hours'
    ),
    check ((status = 'pending') = (reviewed_time is null)),
    check ((status = 'approved') = (answer_id is not null)),
    check (
      (
        status in ('denied', 'withdrawn', 'expired', 'cancelled')
      ) = (refund_txn_id is not null)
    ),
    check (
      (status in ('approved', 'denied', 'withdrawn')) = (reviewer_id is not null)
    ),
    check (
      (status in ('expired', 'cancelled')) = (refund_reason is not null)
    ),
    check (
      (status = 'expired') = (refund_reason is not distinct from 'expired')
    )
  );

-- Only the API and the refund job may access private submissions.
alter table pending_answers enable row level security;

create index pending_answers_contract_pending on pending_answers (contract_id, created_time, id)
where
  status = 'pending';

-- Every status: the daily submission cap counts finished rows too.
create index pending_answers_user_market on pending_answers (contract_id, user_id, created_time);

create index pending_answers_expiry on pending_answers (expires_time, id)
where
  status = 'pending';

create unique index pending_answers_unique_text on pending_answers (contract_id, user_id, lower(btrim(text)))
where
  status = 'pending';

commit;
