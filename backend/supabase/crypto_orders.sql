-- One row for each crypto checkout, saved before the buyer pays. A payment
-- that earned mana also has a row in crypto_payment_intents, whose unique
-- payment id is what stops a second credit.
create table if not exists
  crypto_orders (
    id uuid primary key default gen_random_uuid () not null,
    user_id text not null,
    -- In personalized_mana_offers. Not a foreign key: creating one locks that
    -- table after users, and a card payment locks them the other way around.
    offer_id text,
    provider text default 'unifold'::text not null,
    payment_id text,
    -- The wallet this order asked the buyer's money to be sent to.
    recipient_address text not null,
    -- USDC base units (6 decimals): 10000000 is $10.
    amount_units bigint not null,
    amount_received_units bigint default 0 not null,
    -- How much of the money received is dealt with: mana was added for it, or it
    -- was sent back. Once this is set, only a person adds more mana.
    settled_units bigint default 0 not null,
    -- When enough to pay for the order had first arrived. An offer's deadline is
    -- checked against this.
    paid_time timestamp with time zone,
    status text default 'creating'::text not null,
    last_error text,
    -- When staff were emailed about last_error, or null if they haven't been.
    alerted_time timestamp with time zone,
    -- Written by hand: what staff did about a problem, or a refund.
    staff_note text,
    created_time timestamp with time zone default now() not null,
    -- The last time the status or the amount received changed.
    updated_time timestamp with time zone default now() not null,
    credited_time timestamp with time zone,
    constraint crypto_orders_payment_id_key unique (payment_id),
    constraint crypto_orders_amount_units_check check (amount_units > 0),
    constraint crypto_orders_amount_received_units_check check (amount_received_units >= 0),
    constraint crypto_orders_credited_check check (
      status <> 'credited'
      or settled_units > 0
    ),
    constraint crypto_orders_status_check check (
      status in (
        'creating',
        'awaiting_payment',
        'processing',
        'credited',
        'canceled',
        'failed',
        'needs_review'
      )
    )
  );

-- Foreign Keys
alter table crypto_orders
add constraint crypto_orders_user_id_fkey foreign key (user_id) references users (id);

-- Row Level Security: no policies, so only the backend can read or write.
alter table crypto_orders enable row level security;

-- Indexes
create index if not exists crypto_orders_user_id_idx on crypto_orders (user_id);

create index if not exists crypto_orders_status_created_time_idx on crypto_orders (status, created_time);
