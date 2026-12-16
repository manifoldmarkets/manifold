import { APIHandler } from 'api/helpers/endpoint'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { SUPPORTER_ENTITLEMENT_IDS } from 'common/supporter-config'
import { DAY_MS } from 'common/util/time'
import { getTicketItems } from 'common/shop/items'
import * as dayjs from 'dayjs'
import * as utc from 'dayjs/plugin/utc'
import * as timezone from 'dayjs/plugin/timezone'
dayjs.extend(utc)
dayjs.extend(timezone)

// Re-use the canonical list from supporter-config
const SUBSCRIPTION_ITEM_IDS = [...SUPPORTER_ENTITLEMENT_IDS]
const TICKET_ITEM_IDS = getTicketItems().map((t) => t.id)

export type ShopStats = {
  // Daily subscription sales (supporter tiers)
  subscriptionSales: {
    date: string
    itemId: string
    quantity: number
    revenue: number
  }[]
  // Daily digital goods sales (non-subscription, non-ticket items)
  digitalGoodsSales: {
    date: string
    itemId: string
    quantity: number
    revenue: number
  }[]
  // Ticket sales (all-time, grouped by item)
  ticketSales: {
    itemId: string
    quantity: number
    revenue: number
  }[]
  // Daily merch sales (physical items via Printful — never reach 'COMPLETED'
  // status, so they're tracked separately from `digitalGoodsSales`).
  merchSales: {
    date: string
    itemId: string
    quantity: number
    revenue: number
  }[]
  freeDayMembers: number
  freeDaysAdded: number
  // Current paid subscriber counts by tier
  subscribersByTier: {
    tier: 'basic' | 'plus' | 'premium'
    count: number
    autoRenewCount: number
  }[]
  // Daily subscription counts over time
  subscriptionsOverTime: {
    date: string
    basicCount: number
    plusCount: number
    premiumCount: number
    totalCount: number
  }[]
}

// Currently protected by 1-hour ISR cache from getStaticProps in stats.tsx.
export const getShopStats: APIHandler<'get-shop-stats'> = async (props) => {
  const { limitDays } = props
  const pg = createSupabaseDirectClient()

  const start = dayjs(Date.now())
    .tz('America/Los_Angeles')
    .subtract(limitDays, 'day')
    .startOf('day')
    .toISOString()

  // Get daily subscription sales (supporter tiers only)
  const subscriptionSales = await pg.manyOrNone<{
    date: string
    itemId: string
    quantity: number
    revenue: number
  }>(
    `
    select 
      date_trunc('day', created_time at time zone 'America/Los_Angeles')::date::text as date,
      'supporter-' || tier as "itemId",
      count(*)::int as quantity,
      sum(coalesce(amount_mana, amount_cents))::bigint as revenue
    from membership_payments
    where created_time >= $1 and status = 'paid'
      and (amount_mana > 0 or amount_cents > 0)
    group by date, tier
    order by date, tier
    `,
    [start]
  )

  // Get daily digital goods sales (non-subscription, non-ticket items)
  const excludeFromGoods = [...SUBSCRIPTION_ITEM_IDS, ...TICKET_ITEM_IDS]
  const digitalGoodsSales = await pg.manyOrNone<{
    date: string
    itemId: string
    quantity: number
    revenue: number
  }>(
    `
    select
      date_trunc('day', created_time at time zone 'America/Los_Angeles')::date::text as date,
      item_id as "itemId",
      sum(quantity)::int as quantity,
      sum(price_mana)::bigint as revenue
    from shop_orders
    where created_time >= $1
      and status = 'COMPLETED'
      and item_id != all($2)
    group by date, item_id
    order by date, item_id
    `,
    [start, excludeFromGoods]
  )

  // Get daily merch sales. Merch orders flow PENDING_FULFILLMENT → SHIPPED;
  // they never reach 'COMPLETED' so the digitalGoods query above misses them.
  // Count anything that hasn't been refunded/canceled/failed (CANCELLED,
  // REFUNDED, FAILED) — those are real sales from the user's perspective.
  const merchSales = await pg.manyOrNone<{
    date: string
    itemId: string
    quantity: number
    revenue: number
  }>(
    `
    select
      date_trunc('day', created_time at time zone 'America/Los_Angeles')::date::text as date,
      item_id as "itemId",
      sum(quantity)::int as quantity,
      sum(price_mana)::bigint as revenue
    from shop_orders
    where created_time >= $1
      and status not in ('CANCELLED', 'REFUNDED', 'FAILED')
      and item_id like 'merch-%'
    group by date, item_id
    order by date, item_id
    `,
    [start]
  )

  // Get ticket sales
  const ticketSales = await pg.manyOrNone<{
    itemId: string
    quantity: number
    revenue: number
  }>(
    `
    select
      item_id as "itemId",
      count(*)::int as quantity,
      sum(price_mana)::bigint as revenue
    from shop_orders
    where status = 'COMPLETED'
      and item_id = any($1)
    group by item_id
    `,
    [TICKET_ITEM_IDS]
  )

  // Get current active subscriber counts by tier
  const subscribersByTier = await pg.manyOrNone<{
    tier: 'basic' | 'plus' | 'premium'
    count: number
    autoRenewCount: number
  }>(
    `
    select substr(entitlement_id, length('supporter-') + 1) as tier, count(*)::int as count,
      count(*) filter (where auto_renew)::int as "autoRenewCount"
    from user_entitlements
    where entitlement_id = any($1) and enabled and metadata->>'membershipGrantId' is null
      and (auto_renew or expires_time is null or expires_time > now())
    group by tier order by tier
    `,
    [SUBSCRIPTION_ITEM_IDS]
  )
  const { freeDayMembers, freeDaysAdded } = await pg.one<{
    freeDayMembers: number
    freeDaysAdded: number
  }>(
    `select (select count(distinct user_id)::int from user_entitlements
         where entitlement_id = any($3) and enabled and expires_time > now()
           and metadata->>'membershipGrantId' is not null) as "freeDayMembers",
       coalesce(sum(applied_ms) filter (where status = 'applied' and applied_time >= $1), 0)::float8
       / $2 as "freeDaysAdded"
     from membership_grants where status = 'applied'`,
    [start, DAY_MS, SUBSCRIPTION_ITEM_IDS]
  )

  // Only payments and applied extensions supply paid coverage. An upgrade
  // counts in freeDayMembers while the underlying paid period continues.
  const subscriptionsOverTime = await pg.manyOrNone<{
    date: string
    basicCount: number
    plusCount: number
    premiumCount: number
    totalCount: number
  }>(
    `
    with date_series as (
      select generate_series(
        ($1::timestamptz at time zone 'America/Los_Angeles')::date::timestamp,
        (now() at time zone 'America/Los_Angeles')::date::timestamp,
        interval '1 day'
      ) as dt
    ), coverage as (
      select user_id, tier, period_start, period_end, created_time as recorded_at,
        period_start as payment_start, id
      from membership_payments where status = 'paid'
      union all
      select user_id, applied_tier, applied_from, applied_to, applied_time, null, id
      from membership_grants where status = 'applied'
    ), paid_periods as (
      -- Order by purchase/application time, not coverage start. A later change
      -- can supersede a future extension or even several stacked months.
      select user_id, tier, period_start,
        least(period_end, min(payment_start) over (
          partition by user_id order by recorded_at, payment_start is null, id
          rows between 1 following and unbounded following
        )) as period_end
      from coverage
    )
    select dt::date::text as date,
      count(distinct p.user_id) filter (where tier = 'basic')::int as "basicCount",
      count(distinct p.user_id) filter (where tier = 'plus')::int as "plusCount",
      count(distinct p.user_id) filter (where tier = 'premium')::int as "premiumCount",
      count(distinct p.user_id)::int as "totalCount"
    from date_series ds
    left join paid_periods p on p.period_start < p.period_end
      and p.period_start < (ds.dt + interval '1 day') at time zone 'America/Los_Angeles'
      and p.period_end > ds.dt at time zone 'America/Los_Angeles'
    group by dt
    order by dt
    `,
    [start]
  )

  return {
    subscriptionSales: subscriptionSales ?? [],
    digitalGoodsSales: digitalGoodsSales ?? [],
    ticketSales: ticketSales ?? [],
    merchSales: merchSales ?? [],
    freeDayMembers,
    freeDaysAdded,
    subscribersByTier: subscribersByTier ?? [],
    subscriptionsOverTime: subscriptionsOverTime ?? [],
  }
}
