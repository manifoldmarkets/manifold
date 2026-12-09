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
//
// Where it is stored depends on whether the move has run (see
// backend/shared/src/supabase/user-admin-notes.ts). Before the move it is the
// two keys below under users.data, exactly as the previous code kept it, so
// old and new API instances can run side by side. After the move it is a row
// in user_admin_notes, which only the backend can read.
export type UserAdminNote = {
  // Free-text note set when an admin flags the user for verification, e.g.
  // "suspected alt of @other-user". Kept, marked "(outdated)", once the flag
  // is resolved. An empty string is a real value: a flag can be given one.
  verificationFlagReason?: string
  // The bonusEligibility the user had immediately before an admin flagged them
  // 'requires_verification', so clearing the flag restores it (including
  // 'ineligible', since unset means full default bonuses). Absent when the
  // user was unset before the flag. Only set while a flag is active.
  //
  // Kept exactly as stored. It should be one of RESTORABLE_BONUS_ELIGIBILITIES;
  // anything else is never restored and never dropped silently (see
  // getRestorableSnapshot and hasUnrestorableSnapshot).
  previousBonusEligibility?: string
}

// The two keys the note uses under users.data. toPublicUser drops them
// wherever a user object is built or leaves the server, so a row that carries
// them (every flagged user until the move has run) cannot leak them through
// the API, a page or a websocket.
export const ADMIN_ONLY_USER_KEYS = [
  'verificationFlagReason',
  'previousBonusEligibility',
] as const
export type AdminOnlyUserKey = (typeof ADMIN_ONLY_USER_KEYS)[number]

// The one projection for a user object that anyone may see.
export const toPublicUser = <T extends object>(
  user: T
): Omit<T, AdminOnlyUserKey> =>
  omit(user, ADMIN_ONLY_USER_KEYS) as Omit<T, AdminOnlyUserKey>

const isRestorableBonusEligibility = (
  value: unknown
): value is RestorableBonusEligibility =>
  RESTORABLE_BONUS_ELIGIBILITIES.some((e) => e === value)

// A stored value as text. Missing and null are both "no value"; an empty
// string is a value. Anything that is not text is kept as its JSON text, which
// is also what the move writes for it.
const storedText = (value: unknown): string | undefined =>
  value === undefined || value === null
    ? undefined
    : typeof value === 'string'
    ? value
    : JSON.stringify(value)

const noteOf = (reason: unknown, previous: unknown): UserAdminNote => {
  const verificationFlagReason = storedText(reason)
  const previousBonusEligibility = storedText(previous)
  return {
    ...(verificationFlagReason !== undefined ? { verificationFlagReason } : {}),
    ...(previousBonusEligibility !== undefined
      ? { previousBonusEligibility }
      : {}),
  }
}

// The note as the two keys under users.data hold it.
export const userAdminNoteFromLegacyData = (data: unknown): UserAdminNote => {
  if (typeof data !== 'object' || data === null) return {}
  const record = data as Record<string, unknown>
  return noteOf(record.verificationFlagReason, record.previousBonusEligibility)
}

// The note as a user_admin_notes row holds it (no row: no note).
export const userAdminNoteFromRow = (
  row:
    | {
        verification_flag_reason: string | null
        previous_bonus_eligibility: string | null
      }
    | null
    | undefined
): UserAdminNote =>
  row
    ? noteOf(row.verification_flag_reason, row.previous_bonus_eligibility)
    : {}

export const isEmptyUserAdminNote = (note: UserAdminNote) =>
  note.verificationFlagReason === undefined &&
  note.previousBonusEligibility === undefined

// The state clearing the flag restores, when the stored snapshot is one.
export const getRestorableSnapshot = (
  note: UserAdminNote
): RestorableBonusEligibility | undefined =>
  isRestorableBonusEligibility(note.previousBonusEligibility)
    ? note.previousBonusEligibility
    : undefined

// A snapshot is stored but is not a state a flag can restore. Clearing the
// flag must not treat that as "no snapshot": the user would come out with
// full default bonuses whatever they had before.
export const hasUnrestorableSnapshot = (note: UserAdminNote) =>
  note.previousBonusEligibility !== undefined &&
  !isRestorableBonusEligibility(note.previousBonusEligibility)

export const markFlagReasonOutdated = (reason: string) =>
  reason.endsWith(' (outdated)') ? reason : `${reason} (outdated)`

// An admin flags the user 'requires_verification'. A new reason replaces the
// old one (an empty one too); without one the existing reason stays. The
// snapshot is taken from the state the flag covers: every non-flag value is
// kept, and an unset prior state clears any stale snapshot so it cannot
// resurrect an older value. Re-flagging an already-flagged user keeps the
// snapshot it has.
//
// note and bonusEligibility must be the user's current values, read under the
// user-row lock in the transaction that writes the result.
export const getAdminNoteOnFlag = (
  note: UserAdminNote,
  bonusEligibility: User['bonusEligibility'] | null,
  reason: string | undefined
): UserAdminNote =>
  noteOf(
    reason !== undefined ? reason : note.verificationFlagReason,
    bonusEligibility === 'requires_verification'
      ? note.previousBonusEligibility
      : bonusEligibility
  )

// The flag is over without being cleared by hand: an admin set eligibility
// directly, or the user passed identity verification. The snapshot is spent (a
// stale one would be restored by a later flag/unflag cycle); the reason stays
// for audit, marked outdated. An empty reason stays empty.
export const getAdminNoteOnFlagResolved = (
  note: UserAdminNote
): UserAdminNote => {
  const reason = note.verificationFlagReason
  return noteOf(reason ? markFlagReasonOutdated(reason) : reason, undefined)
}

// An admin/superban bonus block survives identity approval, whether it is the
// current state or the snapshot under an admin flag.
//
// Both arguments must come from the same locked read: a snapshot paired with
// an eligibility read at another moment can say "flagged over nothing" about
// an account that is blocked.
export const keepsBonusBlockOnApproval = (
  bonusEligibility: User['bonusEligibility'] | null,
  note: UserAdminNote
) =>
  bonusEligibility === 'ineligible' ||
  (bonusEligibility === 'requires_verification' &&
    note.previousBonusEligibility === 'ineligible')
