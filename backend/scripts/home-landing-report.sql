-- Cohort start, exclusive end, as-of, Home and Browse exposure names,
-- experiment id, launch. Scan back to launch before filtering entrants.
with
  events as materialized (
    select
      id,
      ts,
      name,
      data,
      data ->> 'browserId' as browser_id
    from
      user_events
    where
      ts >= $7::timestamptz
      and ts < least(
        $3::timestamptz,
        $2::timestamptz + interval '7 days'
      )
      and data ->> 'environment' = 'production'
      and nullif(data ->> 'browserId', '') is not null
      and (
        (
          name in ($4, 'home bet press', 'home card click')
          and data ->> 'experiment' = $6
        )
        or name = $5
        or (
          name in ('bet intent', 'click browse contract')
          and data ->> 'path' = '/'
        )
      )
  ),
  first_exposures as (
    select distinct
      on (browser_id) browser_id,
      ts,
      data ->> 'variant' as variant,
      coalesce(data ->> 'browseParams' = 'true', false) as browse_params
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
      v.data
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
        and data ->> 'variant' is distinct from variant
      ) as conflict,
      bool_or(
        name in ($4, $5)
        and ts >= entry + interval '1 day'
      ) as returned,
      -- A Home grid button can also emit bet intent. Count only one source per arm.
      count(*) filter (
        where
          ts < entry + interval '1 day'
          and (
            (
              variant = 'treatment'
              and name = 'home bet press'
            )
            or (
              variant = 'control'
              and name = 'bet intent'
              and data ->> 'location' in ('browse card', 'contract table')
            )
          )
      ) as presses,
      count(*) filter (
        where
          ts < entry + interval '1 day'
          and (
            (
              variant = 'treatment'
              and name = 'home card click'
            )
            or (
              variant = 'control'
              and name = 'click browse contract'
            )
          )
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
      data ->> 'deviceId' as device_id
    from
      followup
    where
      ts < entry + interval '1 day'
      and nullif(data ->> 'deviceId', '') is not null
  ),
  signups as materialized (
    select distinct
      on (t.browser_id) t.browser_id,
      u.id,
      u.created_time
    from
      users u
      join private_users p on p.id = u.id
      join browser_tokens t on t.device_id = p.data ->> 'initialDeviceToken'
    where
      u.created_time >= $1::timestamptz
      and u.created_time < least(
        $2::timestamptz + interval '1 day',
        $3::timestamptz
      )
      and u.created_time >= t.entry
      and u.created_time < t.entry + interval '1 day'
    order by
      t.browser_id,
      u.created_time,
      u.id
  ),
  funded as (
    select distinct
      s.browser_id
    from
      signups s
      join contract_bets b on b.user_id = s.id
    where
      b.created_time >= $1::timestamptz
      and b.created_time < least(
        $2::timestamptz + interval '2 days',
        $3::timestamptz
      )
      and b.created_time >= s.created_time
      and b.created_time < s.created_time + interval '1 day'
      and b.amount > 0
      and b.shares > 0
      and coalesce(b.is_api, false) = false
      and coalesce(b.is_redemption, false) = false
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
      count(s.id) filter (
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
      count(s.id) filter (
        where
          mature_2d
      ) as signups_in_mature_2d,
      count(f.browser_id) filter (
        where
          mature_2d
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
      left join funded f using (browser_id)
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
