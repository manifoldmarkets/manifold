-- One UTC entry day, exclusive end, as-of, Home and Browse exposure names,
-- and the day's browsers with their follow-up events.
with
  events as materialized (
    select
      *
    from
      jsonb_to_recordset($6::jsonb) as v (
        id bigint,
        ts timestamptz,
        name text,
        browser_id text,
        device_id text,
        variant text,
        browse_params boolean,
        location text
      )
  ),
  first_exposures as (
    select distinct
      on (browser_id) browser_id,
      ts,
      variant,
      browse_params
    from
      events
    where
      name = $4
    order by
      browser_id,
      ts,
      id
  ),
  entrants as materialized (
    select
      *,
      ts <= $3::timestamptz - interval '1 day' as mature_1d,
      ts <= $3::timestamptz - interval '2 days' as mature_2d,
      ts <= $3::timestamptz - interval '7 days' as mature_7d
    from
      first_exposures
    where
      ts >= $1::timestamptz
      and ts < $2::timestamptz
  ),
  followup as materialized (
    select
      e.browser_id,
      e.ts as entry,
      e.variant,
      v.ts,
      v.name,
      v.variant as observed_variant,
      v.device_id,
      v.location
    from
      entrants e
      join events v using (browser_id)
    where
      v.ts >= e.ts
      and v.ts < e.ts + interval '7 days'
  ),
  engagement as (
    select
      browser_id,
      bool_or(
        name = $4
        and observed_variant is distinct from variant
      ) as conflict,
      bool_or(
        name in ($4, $5)
        and ts >= entry + interval '1 day'
      ) as returned,
      count(*) filter (
        where
          ts < entry + interval '1 day'
          and (
            name = 'home bet press'
            or (
              name = 'bet intent'
              and location in ('browse card', 'contract table')
            )
          )
      ) as presses,
      count(*) filter (
        where
          ts < entry + interval '1 day'
          and name in ('home card click', 'click browse contract')
      ) as clicks
    from
      followup
    group by
      browser_id
  ),
  browser_tokens as (
    -- Device tokens rotate at logout. The browser id stays the same.
    select distinct
      browser_id,
      entry,
      device_id
    from
      followup
    where
      ts < entry + interval '1 day'
      and nullif(device_id, '') is not null
  ),
  signup_accounts as materialized (
    select
      t.browser_id,
      u.id,
      u.created_time,
      least(
        u.created_time + interval '1 day',
        $3::timestamptz
      ) as deadline
    from
      users u
      -- Look up the token only for accounts created in the signup window.
      join lateral (
        select
          data ->> 'initialDeviceToken' as device_id
        from
          private_users
        where
          id = u.id
        limit
          1
      ) p on true
      join browser_tokens t on t.device_id = p.device_id
    where
      u.created_time >= $1::timestamptz
      and u.created_time < least(
        $2::timestamptz + interval '1 day',
        $3::timestamptz
      )
      and u.created_time >= t.entry
      and u.created_time < t.entry + interval '1 day'
  ),
  signups as materialized (
    -- Any account can fund the browser. Only the first sets the signup day.
    select
      s.browser_id,
      min(s.created_time) as created_time,
      bool_or(trade.funded) as funded
    from
      signup_accounts s
      left join lateral (
        select
          true as funded
        from
          contract_bets b
        where
          b.user_id = s.id
          and b.created_time >= s.created_time
          and b.created_time < s.deadline
          and b.amount > 0
          and b.shares > 0
          and coalesce(b.is_api, false) = false
          and coalesce(b.is_redemption, false) = false
          -- A resting order counts at its first positive fill, never before
          -- placement. Only a missing or empty history uses placement alone.
          and case
            when jsonb_typeof(b.data -> 'fills') = 'array' then case
              when jsonb_array_length(b.data -> 'fills') = 0 then extract(
                epoch
                from
                  b.created_time
              ) * 1000
              else (
                select
                  case
                    when min(filled.filled_ms) is null then null
                    else greatest(
                      min(filled.filled_ms),
                      extract(
                        epoch
                        from
                          b.created_time
                      ) * 1000
                    )
                  end
                from
                  (
                    select
                      case
                        when jsonb_typeof(fill -> 'timestamp') = 'number' then (fill ->> 'timestamp')::numeric
                      end as filled_ms,
                      case
                        when jsonb_typeof(fill -> 'amount') = 'number' then (fill ->> 'amount')::numeric
                      end as amount
                    from
                      jsonb_array_elements(b.data -> 'fills') fill
                  ) filled
                where
                  filled.amount > 0
              )
            end
            else extract(
              epoch
              from
                b.created_time
            ) * 1000
          end < extract(
            epoch
            from
              s.deadline
          ) * 1000
        union all
        select
          true
        from
          contract_perp_events p
        where
          p.user_id = s.id
          and p.ts >= s.created_time
          and p.ts < s.deadline
          and p.event_type in ('open', 'add')
          and p.data ->> 'reason' is distinct from 'flip'
          and p.data ->> 'reason' is distinct from 'resolve-market'
          and p.data ->> 'isApi' is distinct from 'true'
        limit
          1
      ) trade on true
    group by
      s.browser_id
  ),
  summary as (
    select
      e.variant,
      e.browse_params,
      count(*) as entrants,
      count(*) filter (
        where
          e.browse_params
      ) as with_browse_params,
      count(*) filter (
        where
          g.conflict
      ) as assignment_conflicts,
      count(*) filter (
        where
          mature_1d
      ) as mature_1d,
      count(s.browser_id) filter (
        where
          mature_1d
      ) as signups_1d,
      coalesce(
        sum(g.presses) filter (
          where
            mature_1d
        ),
        0
      ) as bet_presses,
      coalesce(
        sum(g.clicks) filter (
          where
            mature_1d
        ),
        0
      ) as market_clicks,
      count(*) filter (
        where
          mature_2d
      ) as mature_2d,
      count(s.browser_id) filter (
        where
          mature_2d
      ) as signups_in_mature_2d,
      count(*) filter (
        where
          mature_2d
          and s.funded
      ) as funded,
      count(*) filter (
        where
          mature_7d
      ) as mature_7d,
      count(*) filter (
        where
          mature_7d
          and g.returned
      ) as returned
    from
      entrants e
      join engagement g using (browser_id)
      left join signups s using (browser_id)
    group by
      grouping sets ((e.variant), (e.variant, e.browse_params))
  ),
  calendar_events as (
    select
      variant,
      ts::date as day,
      false as signup
    from
      entrants
    union all
    select
      e.variant,
      s.created_time::date,
      true
    from
      signups s
      join entrants e using (browser_id)
  ),
  daily as (
    select
      day,
      variant,
      count(*) filter (
        where
          not signup
      ) as entrants,
      count(*) filter (
        where
          signup
      ) as signups
    from
      calendar_events
    group by
      day,
      variant
  )
select
  coalesce(
    (
      select
        json_agg(
          s
          order by
            variant,
            browse_params nulls first
        )
      from
        summary s
    ),
    '[]'
  ) as summary,
  coalesce(
    (
      select
        json_agg(
          d
          order by
            day,
            variant
        )
      from
        daily d
    ),
    '[]'
  ) as daily;
