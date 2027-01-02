-- Crypto checkout through Unifold: orders saved before the buyer pays, which
-- provider each credited payment came through, and an on/off switch for new
-- orders on the admin page. Run this before deploying the API.
begin;

set
  local lock_timeout = '5s';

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
    constraint crypto_orders_user_id_fkey foreign key (user_id) references users (id),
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

alter table crypto_orders enable row level security;

create index if not exists crypto_orders_user_id_idx on crypto_orders (user_id);

create index if not exists crypto_orders_status_created_time_idx on crypto_orders (status, created_time);

-- Every row so far came through Daimo.
alter table crypto_payment_intents
add column if not exists provider text default 'daimo'::text not null;

-- On to start with. The toggle's first press on a missing row turns it off.
insert into
  system_trading_status (token, status)
values
  ('CRYPTO', true)
on conflict (token) do nothing;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on crypto_orders from %I', r);
    end if;
  end loop;
end
$$;

commit;
