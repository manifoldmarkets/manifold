-- Run independently of schema DDL, then repeat after the last old writer exits.
begin;

set
  local lock_timeout = '5s';

set
  local time zone 'UTC';

do $$
declare
  charge record;
  previous_user text;
  previous_tier text;
  previous_charge_time timestamptz;
  previous_end timestamptz;
  starts_at timestamptz;
  ends_at timestamptz;
  paid_expiry timestamptz;
  payment_kind text;
begin
  for charge in
    with charges as (
      select t.from_id as user_id, t.id::text, t.created_time, t.amount,
        -- txnToRow nests item data. Older transactions use flat fields.
        coalesce(t.data -> 'data', t.data) as details
      from txns t
      where t.category = 'MEMBERSHIP_PAYMENT' and t.to_id = 'BANK' and t.amount > 0
      union all
      -- A fully credited replacement has an order but no debit.
      select o.user_id, 'shop-order:' || o.id, o.created_time, 0,
        jsonb_build_object('itemId', o.item_id)
      from shop_orders o
      where o.status = 'COMPLETED' and o.price_mana = 0 and o.txn_id is null
        and o.item_id in ('supporter-basic', 'supporter-plus', 'supporter-premium')
    )
    select c.*, replace(c.details ->> 'itemId', 'supporter-', '') as tier,
      lead(c.id) over (partition by c.user_id order by c.created_time, c.id) is null as latest,
      e.granted_time, e.expires_time
    from charges c
    join users u on u.id = c.user_id
    left join user_entitlements e on e.user_id = c.user_id
      and e.entitlement_id = c.details ->> 'itemId' and e.enabled
      and e.metadata ->> 'membershipGrantId' is null
    where c.details ->> 'itemId' in ('supporter-basic', 'supporter-plus', 'supporter-premium')
    order by c.user_id, c.created_time, c.id
  loop
    starts_at := charge.created_time;
    payment_kind := 'start';
    if previous_user = charge.user_id then
      -- A renewal stacks on the extended expiry, even if the original
      -- purchased month has already ended. Keep the free interval separate.
      select greatest(previous_end, max(g.applied_to)) into previous_end
      from membership_grants g
      where g.user_id = charge.user_id and g.status = 'applied'
        and g.applied_tier = previous_tier
        and g.applied_time >= previous_charge_time
        and g.applied_time < charge.created_time;
    end if;
    if charge.amount = 0 then
      payment_kind := 'change';
    elsif previous_user = charge.user_id and previous_end > starts_at then
      if previous_tier = charge.tier then
        payment_kind := 'renewal';
        starts_at := previous_end;
      else
        payment_kind := 'change';
      end if;
    end if;
    if charge.details ->> 'isAutoRenewal' = 'true' then
      payment_kind := 'renewal';
    end if;

    ends_at := starts_at + interval '30 days';
    if charge.latest and charge.expires_time > ends_at then
      -- The rollout pass can see extensions made after the last old-writer
      -- payment. Only use the paid portion of this entitlement to repair it.
      select charge.expires_time - coalesce(sum(g.applied_to - g.applied_from), interval '0')
      into paid_expiry
      from membership_grants g
      where g.user_id = charge.user_id and g.status = 'applied'
        and g.applied_tier = charge.tier
        and g.applied_time >= greatest(charge.created_time, charge.granted_time)
        and g.applied_to <= charge.expires_time;
      ends_at := greatest(ends_at, paid_expiry);
    end if;

    insert into membership_payments (
      user_id, rail, tier, kind, amount_mana, period_start, period_end, external_id, created_time
    ) values (
      charge.user_id, 'mana', charge.tier, payment_kind, charge.amount,
      starts_at, ends_at, charge.id::text, charge.created_time
    ) on conflict (external_id) do nothing;

    previous_user := charge.user_id;
    previous_tier := charge.tier;
    previous_charge_time := charge.created_time;
    previous_end := ends_at;
  end loop;
end
$$;

commit;
