import { updateUser } from 'shared/supabase/users'
import {
  lockUserAdminNote,
  writeUserAdminNote,
} from 'shared/supabase/user-admin-notes'
import { getUser, log, getContractSupabase } from 'shared/utils'
import { broadcastUpdatedUser } from 'shared/websockets/helpers'
import { runTxnFromBank } from 'shared/txn/run-txn'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import {
  LEGACY_REFERRAL_VERIFY_BONUS,
  LEGACY_VERIFIED_SIGNUP_TOP_UP,
  VERIFIED_SIGNUP_BONUS_DESCRIPTION,
} from 'common/economy'
import { SignupBonusTxn } from 'common/txn'
import { paysLegacyReferralHalves, User } from 'common/user'
import {
  getAdminNoteOnFlagResolved,
  keepsBonusBlockOnApproval,
} from 'common/user-admin-notes'
import { createReferralNotification } from 'shared/create-notification'
import { payReferralBonus } from 'shared/referral-bonus'

// What an identity approval does to the user: mark them verified (unlocks
// prize drawings and commenting early, and clears an admin flag).
// Verification pays nothing for accounts created since signup started paying
// the full bonus up front; accounts created before that still get the top-up
// and referral half they were promised.
//
// Everything that decides what the approval grants (the bonus block, the
// prize pin, the legacy payouts) is read inside the transaction, under the
// user-row lock, in each attempt. An admin clearing or changing a flag while
// the approval is in flight is therefore either wholly before it or wholly
// after it, never half seen: an account that was bonus-blocked the whole time
// cannot come out verified.
export const applyIdenfyApproval = async (userId: string) => {
  // Read ahead only to find who referred the user, so the referrer can be
  // loaded before the transaction. Nothing is decided from this read.
  const userBefore = await getUser(userId)
  if (!userBefore) return

  // Only referrals recorded before signup-time payouts have a legacy verify
  // half left to pay; skip the lookups for everyone else.
  const referrerId = userBefore.referredByUserId
  const mayOweLegacyReferralHalf =
    !!referrerId &&
    referrerId !== userId &&
    paysLegacyReferralHalves(userBefore)
  const referrer =
    mayOweLegacyReferralHalf && referrerId ? await getUser(referrerId) : null
  const referredByContract =
    referrer && userBefore.referredByContractId
      ? await getContractSupabase(userBefore.referredByContractId)
      : undefined

  // SERIALIZABLE isolation + retry: protects the signup-bonus and
  // referral-verify dedupe SELECTs against concurrent iDenfy webhook
  // retries (timeouts trigger retries, and the same scanRef can arrive
  // multiple times). Without this, two concurrent callbacks could both
  // miss the dedup and double-pay.
  const outcome = await runTransactionWithRetries(async (tx) => {
    const locked = await lockUserAdminNote(tx, userId)
    if (!locked) return null
    const { user, note, store } = locked

    // An admin/superban bonus block survives approval — current, or the
    // snapshot under an admin flag. Such an account earns neither legacy
    // payout below.
    const keepsBonusBlock = keepsBonusBlockOnApproval(
      user.bonusEligibility,
      note
    )

    // What to announce once this attempt has committed.
    const userUpdates: (Partial<User> & { id: string })[] = []

    // Mark verified and pin prize eligibility. Pinning 'eligible'
    // (rather than leaving it unset to fall back through
    // isIdentityVerified) means an admin who later flags the user
    // bonus-ineligible doesn't accidentally also cut prize access —
    // the two axes stay decoupled once iDenfy has approved.
    //
    // An admin/superban bonus block ('ineligible') survives approval,
    // whether it's current or the snapshot under an admin flag:
    // iDenfy no longer writes it, so passing KYC must not clear it.
    // (An admin flag, 'requires_verification', is what verification
    // is meant to clear.) A blocked account's prize state is left
    // alone too — the sweepstakes endpoints gate on prize eligibility
    // alone, so pinning 'eligible' would let a superbanned account
    // that passes KYC buy tickets and claim cash. With it unset, the
    // isIdentityVerified fallback stays false for 'ineligible'.
    // Approval resolves any flag, so its snapshot is spent either way;
    // the flag reason stays in the admin note, marked outdated.
    await writeUserAdminNote(
      tx,
      userId,
      store,
      getAdminNoteOnFlagResolved(note)
    )
    userUpdates.push(
      await updateUser(
        tx,
        userId,
        {
          bonusEligibility: keepsBonusBlock ? 'ineligible' : 'verified',
          ...(keepsBonusBlock ? {} : { prizeEligibility: 'eligible' }),
        },
        { broadcast: false }
      )
    )

    // Legacy accounts were created with signupBonusPaid 0 (or, much older,
    // undefined) and promised the top-up on verification. Topped-up accounts
    // hold LEGACY_VERIFIED_SIGNUP_TOP_UP; accounts created since hold the
    // full STARTING_BALANCE paid at signup.
    const owesLegacyTopUp = !keepsBonusBlock && !user.signupBonusPaid

    // Pay the legacy top-up if not already paid. Match on description,
    // not category alone: the next-day signup bonus shares the
    // SIGNUP_BONUS category, and a category-only check skipped this
    // payment for any user whose next-day bonus landed before iDenfy
    // approval.
    if (owesLegacyTopUp) {
      const existingSignupTxn = await tx.oneOrNone(
        `SELECT 1 FROM txns WHERE to_id = $1
             AND category = 'SIGNUP_BONUS'
             AND data->>'description' = $2`,
        [userId, VERIFIED_SIGNUP_BONUS_DESCRIPTION]
      )
      if (!existingSignupTxn) {
        const signupBonusTxn: Omit<
          SignupBonusTxn,
          'id' | 'createdTime' | 'fromId'
        > = {
          fromType: 'BANK',
          toId: userId,
          toType: 'USER',
          amount: LEGACY_VERIFIED_SIGNUP_TOP_UP,
          token: 'M$',
          category: 'SIGNUP_BONUS',
          description: VERIFIED_SIGNUP_BONUS_DESCRIPTION,
        }
        await runTxnFromBank(tx, signupBonusTxn)
        userUpdates.push(
          await updateUser(
            tx,
            userId,
            { signupBonusPaid: LEGACY_VERIFIED_SIGNUP_TOP_UP },
            { broadcast: false }
          )
        )
        log(
          `Paid legacy signup top-up of ${LEGACY_VERIFIED_SIGNUP_TOP_UP} to user ${userId} after identity verification`
        )
      }
    }

    // Pay the legacy verify half of a pre-signup-payout referral,
    // matching the legacy first-bet half in on-create-bet.ts. Decided from
    // the locked row: a blocked account pays none, and the referral must
    // still be the one the referrer was loaded for.
    const owesLegacyReferralHalf =
      !keepsBonusBlock &&
      !!referrer &&
      user.referredByUserId === referrer.id &&
      paysLegacyReferralHalves(user)
    const referralBonusAmount =
      owesLegacyReferralHalf && referrer
        ? await payReferralBonus(tx, {
            referrer,
            referredUserId: userId,
            referredContractId: referredByContract?.id,
            bonusType: 'verify',
            baseAmount: LEGACY_REFERRAL_VERIFY_BONUS,
          })
        : null
    return { userUpdates, referralBonusAmount }
  })
  if (!outcome) return

  // Only once the approval has committed. An attempt that was rolled back
  // and retried announces nothing.
  for (const userUpdate of outcome.userUpdates) broadcastUpdatedUser(userUpdate)

  // Send referral notification outside transaction
  if (outcome.referralBonusAmount && referrer) {
    await createReferralNotification(
      referrer.id,
      userBefore,
      outcome.referralBonusAmount.toString(),
      referredByContract ?? undefined,
      'verify'
    )
  }
}
