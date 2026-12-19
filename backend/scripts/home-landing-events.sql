-- Read one UTC day. Only Home exposures before the cohort establish prior visits.
-- Text preserves timestamp precision and bigint ids through the JSON round trip.
select
  id::text,
  ts::text,
  name,
  data ->> 'browserId' as browser_id,
  data ->> 'deviceId' as device_id,
  data ->> 'variant' as variant,
  coalesce(data ->> 'browseParams' = 'true', false) as browse_params,
  data ->> 'location' as location
from
  user_events
where
  ts >= $1::timestamptz
  and ts < $2::timestamptz
  and (
    (
      name = $4
      and data ->> 'experiment' = $6
    )
    or (
      ts >= $3::timestamptz
      and (
        name = $5
        or (
          name in ('home bet press', 'home card click')
          and data ->> 'experiment' = $6
        )
        or (
          name in ('bet intent', 'click browse contract')
          and data ->> 'path' = '/'
        )
      )
    )
  )
  and data ->> 'environment' = 'production'
  and nullif(data ->> 'browserId', '') is not null;
