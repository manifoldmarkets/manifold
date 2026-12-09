select c.data ->> 'sportsLeague' as league, round(count(*) / 28.0, 1) as games_per_day
from contracts c
where c.creator_id = $1
  and c.data ->> 'sportsEventId' like 'odds:%'
  and c.created_time > now() - interval '28 days'
group by 1
order by 2 desc;
