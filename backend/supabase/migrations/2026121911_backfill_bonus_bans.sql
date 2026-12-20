begin;

set local lock_timeout = '5s';

-- Trophy claims are now blocked only by the new 'bonus' ban type, no longer
-- by posting or trading bans. A super ban now adds a 'bonus' ban. Give one to
-- the accounts already super banned (permanent posting, market control and
-- trading bans), so they stay unable to claim trophies. Run before deploying
-- the new claim check and again after all old super-ban writers drain.
-- Preserve any moderator decision to lift, shorten or replace the bonus ban.
insert into user_bans (user_id, ban_type, reason, created_by, end_time)
select b.user_id, 'bonus',
  'Backfilled with the bonus ban type: account was super banned', null, null
from user_bans b
where b.ended_at is null and b.end_time is null
  and b.ban_type in ('posting', 'marketControl', 'trading')
group by b.user_id
having count(distinct b.ban_type) = 3
  and not exists (
    select 1 from user_bans x
    where x.user_id = b.user_id and x.ban_type = 'bonus'
  );

commit;
