import { omit } from 'lodash'
import { User } from './user'

// Bonus states an admin flag can sit on top of, and restore when it is cleared.
export const RESTORABLE_BONUS_ELIGIBILITIES = [
  'verified',
  'grandfathered',
  'eligible',
  'ineligible',
] as const
export type RestorableBonusEligibility =
  (typeof RESTORABLE_BONUS_ELIGIBILITIES)[number]

// What admins record about a user and nobody else may read, the user included.
// Stored in the user_admin_notes table, which has no read policy (service role
// only). It must never live in users.data: that row is readable by anyone.
export type UserAdminNote = {
  // Free-text note set when an admin flags the user for verification, e.g.
  // "suspected alt of @other-user". Kept, marked "(outdated)", once the flag
  // is resolved.
  verificationFlagReason?: string
  // The bonusEligibility the user had immediately before an admin flagged them
  // 'requires_verification', so clearing the flag restores it (including
  // 'ineligible', since unset means full default bonuses). Absent when the
  // user was unset before the flag. Only set while a flag is active.
  previousBonusEligibility?: RestorableBonusEligibility
}

// The keys these notes used under users.data before they moved to their own
// table. Nothing writes them any more; toPublicUser drops them wherever a user
// object is built or leaves the server, so a row that still carries one (before
// the cleanup migration has run, or after a mistaken write) cannot leak it.
export const ADMIN_ONLY_USER_KEYS = [
  'verificationFlagReason',
  'previousBonusEligibility',
] as const

// The one projection for a user object that anyone may see.
export const toPublicUser = <T extends object>(user: T): T =>
  omit(user, ADMIN_ONLY_USER_KEYS) as T

const isRestorableBonusEligibility = (
  value: unknown
): value is RestorableBonusEligibility =>
  RESTORABLE_BONUS_ELIGIBILITIES.some((e) => e === value)

export type UserAdminNoteRow = {
  // The user's row in user_admin_notes, null when there is none.
  verification_flag_reason: string | null
  previous_bonus_eligibility: string | null
  // The same two values where they used to live, under users.data.
  legacy_verification_flag_reason: string | null
  legacy_previous_bonus_eligibility: string | null
}

// A user's note from storage. Normally that is the table row. A user who still
// has a legacy key under users.data has not had their note written since the
// move (every write here removes those keys), so for them the legacy pair is
// the whole note: a flag set before the move still restores correctly until
// the cleanup migration has copied it over. Remove the fallback once that
// migration has run everywhere.
export const resolveUserAdminNote = (
  row: UserAdminNoteRow | null | undefined
): UserAdminNote => {
  if (!row) return {}
  const hasLegacy =
    row.legacy_verification_flag_reason !== null ||
    row.legacy_previous_bonus_eligibility !== null
  const reason = hasLegacy
    ? row.legacy_verification_flag_reason
    : row.verification_flag_reason
  const previous = hasLegacy
    ? row.legacy_previous_bonus_eligibility
    : row.previous_bonus_eligibility
  return {
    ...(reason ? { verificationFlagReason: reason } : {}),
    ...(isRestorableBonusEligibility(previous)
      ? { previousBonusEligibility: previous }
      : {}),
  }
}

export const isEmptyUserAdminNote = (note: UserAdminNote) =>
  !note.verificationFlagReason && !note.previousBonusEligibility

export const markFlagReasonOutdated = (reason: string) =>
  reason.endsWith(' (outdated)') ? reason : `${reason} (outdated)`

// An admin flags the user 'requires_verification'. A new reason replaces the
// old one; without one the existing reason stays. The snapshot is taken from
// the state the flag covers: every non-flag value is restorable, and an unset
// prior state clears any stale snapshot so it cannot resurrect an older value.
// Re-flagging an already-flagged user keeps the snapshot it has.
export const getAdminNoteOnFlag = (
  note: UserAdminNote,
  bonusEligibility: User['bonusEligibility'],
  reason: string | undefined
): UserAdminNote => {
  const verificationFlagReason =
    reason !== undefined ? reason : note.verificationFlagReason
  const previousBonusEligibility =
    bonusEligibility === 'requires_verification'
      ? note.previousBonusEligibility
      : bonusEligibility
  return {
    ...(verificationFlagReason ? { verificationFlagReason } : {}),
    ...(previousBonusEligibility ? { previousBonusEligibility } : {}),
  }
}

// The flag is over without being cleared by hand: an admin set eligibility
// directly, or the user passed identity verification. The snapshot is spent (a
// stale one would be restored by a later flag/unflag cycle); the reason stays
// for audit, marked outdated.
export const getAdminNoteOnFlagResolved = (
  note: UserAdminNote
): UserAdminNote =>
  note.verificationFlagReason
    ? {
        verificationFlagReason: markFlagReasonOutdated(
          note.verificationFlagReason
        ),
      }
    : {}

// An admin/superban bonus block survives identity approval, whether it is the
// current state or the snapshot under an admin flag.
export const keepsBonusBlockOnApproval = (
  bonusEligibility: User['bonusEligibility'],
  note: UserAdminNote
) =>
  bonusEligibility === 'ineligible' ||
  (bonusEligibility === 'requires_verification' &&
    note.previousBonusEligibility === 'ineligible')
