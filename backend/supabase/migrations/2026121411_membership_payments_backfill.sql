-- Run independently of schema DDL, then repeat after the last old writer exits.
begin;

set local lock_timeout = '5s';
set local time zone 'UTC';

do $$
declare
  charge record;
  previous_user text;
  previous_tier text;
  previous_end timestamptz;
  starts_at timestamptz;
  ends_at timestamptz;
  payment_kind text;
begin
  for charge in
    with charges as (
      select t.from_id as user_id, t.id, t.created_time, t.amount,
        -- txnToRow nests item data. Older transactions use flat fields.
        coalesce(t.data -> 'data', t.data) as details
      from txns t
      join users u on u.id = t.from_id
      where t.category = 'MEMBERSHIP_PAYMENT' and t.to_id = 'BANK' and t.amount > 0
    )
    select c.*, replace(c.details ->> 'itemId', 'supporter-', '') as tier,
      lead(c.id) over (partition by c.user_id order by c.created_time, c.id) is null as latest,
      e.expires_time
    from charges c
    left join user_entitlements e on e.user_id = c.user_id
      and e.entitlement_id = c.details ->> 'itemId' and e.enabled
      and e.metadata ->> 'membershipGrantId' is null
    where c.details ->> 'itemId' in ('supporter-basic', 'supporter-plus', 'supporter-premium')
    order by c.user_id, c.created_time, c.id
  loop
    starts_at := charge.created_time;
    payment_kind := 'start';
    if previous_user = charge.user_id and previous_end > starts_at then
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
      ends_at := charge.expires_time;
    end if;

    insert into membership_payments (
      user_id, rail, tier, kind, amount_mana, period_start, period_end, external_id, created_time
    ) values (
      charge.user_id, 'mana', charge.tier, payment_kind, charge.amount,
      starts_at, ends_at, charge.id::text, charge.created_time
    ) on conflict (external_id) do nothing;

    previous_user := charge.user_id;
    previous_tier := charge.tier;
    previous_end := ends_at;
  end loop;
end
$$;

commit;
