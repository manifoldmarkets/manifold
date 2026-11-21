-- Moves the admin-only notes out of users.data (readable by anyone) into
-- user_admin_notes, then removes the two keys from users.data.
--
-- Step 2 of 2. Apply AFTER the API that uses user_admin_notes is live on every
-- instance, never before: the previous API reads the pre-flag snapshot from
-- users.data, so under it "clear flag" would restore nothing. The new API
-- reads these keys as a fallback until this has run, so nothing is lost in
-- between.
--
-- Safe to re-run, and worth re-running once if an old API instance may still
-- have been serving when it first ran (old code writes the keys back).
--
-- Size: one pass over users, and it writes only the rows that carry a key
-- (users an admin has flagged: 1 of 1,286 on dev). A single statement is
-- enough; there is no trigger on users to fire. To see the count first:
--   select count(*) from users
--   where data ? 'verificationFlagReason' or data ? 'previousBonusEligibility';
--
-- One statement, so the keys are removed from exactly the rows that were
-- copied. A user who still has a key with a value has not had their note
-- written by the new API (it removes both keys on every write), so the legacy
-- pair is their current note and replaces any row they have. This is the same
-- rule the API's fallback applies (resolveUserAdminNote).
with
  legacy as (
    select
      id,
      (
        data ->> 'verificationFlagReason' is not null
        or data ->> 'previousBonusEligibility' is not null
      ) as has_value,
      nullif(data ->> 'verificationFlagReason', '') as verification_flag_reason,
      case
        when data ->> 'previousBonusEligibility' in (
          'verified',
          'grandfathered',
          'eligible',
          'ineligible'
        ) then data ->> 'previousBonusEligibility'
      end as previous_bonus_eligibility
    from
      users
    where
      data ? 'verificationFlagReason'
      or data ? 'previousBonusEligibility'
    for update
  ),
  copied as (
    insert into
      user_admin_notes (
        user_id,
        verification_flag_reason,
        previous_bonus_eligibility
      )
    select
      id,
      verification_flag_reason,
      previous_bonus_eligibility
    from
      legacy
    where
      has_value
    on conflict (user_id) do
    update
    set
      verification_flag_reason = excluded.verification_flag_reason,
      previous_bonus_eligibility = excluded.previous_bonus_eligibility,
      updated_time = now()
    returning
      user_id
  )
update users
set
  data = users.data - 'verificationFlagReason' - 'previousBonusEligibility'
from
  legacy
where
  users.id = legacy.id;

-- A legacy pair that held nothing usable leaves an empty row: drop those.
delete from user_admin_notes
where
  verification_flag_reason is null
  and previous_bonus_eligibility is null;

-- Afterwards this must return 0:
--   select count(*) from users
--   where data ? 'verificationFlagReason' or data ? 'previousBonusEligibility';
