-- Crypto payments that were credited with mana. The unique intent_id (the
-- provider's payment id) is what stops a second credit. Unpaid orders belong in
-- crypto_orders: every row here counts as a past purchase.
create table if not exists
  crypto_payment_intents (
    id bigint primary key generated always as identity not null,
    intent_id text not null,
    user_id text not null,
    created_time timestamp with time zone default now() not null,
    usdc_amount numeric(20, 6),
    mana_amount integer,
    offer_id text,
    provider text default 'daimo'::text not null
  );

-- Foreign Keys
alter table crypto_payment_intents
add constraint crypto_payment_intents_user_id_fkey foreign key (user_id) references users (id);

alter table crypto_payment_intents
add constraint crypto_payment_intents_offer_id_fkey foreign key (offer_id) references personalized_mana_offers (id);

-- Row Level Security
alter table crypto_payment_intents enable row level security;

-- Indexes
drop index if exists crypto_payment_intents_pkey;

create unique index crypto_payment_intents_pkey on public.crypto_payment_intents using btree (id);

drop index if exists crypto_payment_intents_intent_id_idx;

create unique index crypto_payment_intents_intent_id_idx on public.crypto_payment_intents using btree (intent_id);

drop index if exists crypto_payment_intents_user_id_idx;

create index crypto_payment_intents_user_id_idx on public.crypto_payment_intents using btree (user_id);
