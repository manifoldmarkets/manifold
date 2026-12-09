import { toUserAPIResponse } from 'common/api/user-types'
import { convertUser } from 'common/supabase/users'
import { Row } from 'common/supabase/utils'
import { User } from 'common/user'
import {
  ADMIN_ONLY_USER_KEYS,
  getAdminNoteOnFlag,
  getAdminNoteOnFlagResolved,
  getRestorableSnapshot,
  hasUnrestorableSnapshot,
  isEmptyUserAdminNote,
  keepsBonusBlockOnApproval,
  markFlagReasonOutdated,
  toPublicUser,
  userAdminNoteFromLegacyData,
  userAdminNoteFromRow,
} from './user-admin-notes'

// A users row that carries the two admin-only keys in data, next to ordinary
// public fields: every flagged user's row until the move has run.
const legacyData = {
  avatarUrl: 'https://example.com/a.png',
  bio: 'hello',
  bonusEligibility: 'requires_verification',
  verificationFlagReason: 'suspected alt of @other-user',
  previousBonusEligibility: 'ineligible',
  creatorTraders: { daily: 0, weekly: 0, monthly: 0, allTime: 0 },
  streakForgiveness: 0,
}
const legacyRow = {
  id: 'user-1',
  name: 'Alice',
  username: 'alice',
  created_time: '2026-01-01T00:00:00.000Z',
  balance: 100,
  cash_balance: 0,
  spice_balance: 0,
  total_deposits: 100,
  total_cash_deposits: 0,
  data: legacyData,
} as unknown as Row<'users'>

const expectNoAdminOnlyKeys = (value: unknown) => {
  // Checked on the serialized form too: that is what leaves the server.
  const json = JSON.stringify(value)
  for (const key of ADMIN_ONLY_USER_KEYS) {
    expect(value).not.toHaveProperty(key)
    expect(json).not.toContain(key)
  }
  expect(json).not.toContain('suspected alt')
}

describe('toPublicUser', () => {
  it('names exactly the two admin-only keys', () => {
    expect([...ADMIN_ONLY_USER_KEYS].sort()).toEqual([
      'previousBonusEligibility',
      'verificationFlagReason',
    ])
  })

  it('drops the admin-only keys and keeps everything else', () => {
    const publicUser = toPublicUser({ id: 'user-1', ...legacyData })
    expectNoAdminOnlyKeys(publicUser)
    expect(publicUser).toEqual({
      id: 'user-1',
      avatarUrl: 'https://example.com/a.png',
      bio: 'hello',
      bonusEligibility: 'requires_verification',
      creatorTraders: { daily: 0, weekly: 0, monthly: 0, allTime: 0 },
      streakForgiveness: 0,
    })
  })

  it('has a type that no longer offers the keys it removed', () => {
    const publicUser = toPublicUser({
      id: 'user-1',
      verificationFlagReason: 'x',
      previousBonusEligibility: 'verified',
    })
    // If the return type promised these again, the two lines below would stop
    // being type errors and this file would no longer compile.
    // @ts-expect-error the projection has no verificationFlagReason
    expect(publicUser.verificationFlagReason).toBeUndefined()
    // @ts-expect-error the projection has no previousBonusEligibility
    expect(publicUser.previousBonusEligibility).toBeUndefined()
    expect(publicUser.id).toBe('user-1')
  })

  it('does not change the object it is given', () => {
    const input = { id: 'user-1', ...legacyData }
    toPublicUser(input)
    expect(input.verificationFlagReason).toBe('suspected alt of @other-user')
    expect(input.previousBonusEligibility).toBe('ineligible')
  })

  it('drops a key even when its value is empty or null', () => {
    const publicUser = toPublicUser({
      id: 'user-1',
      verificationFlagReason: '',
      previousBonusEligibility: null,
    })
    expect(Object.keys(publicUser)).toEqual(['id'])
  })

  it('leaves a partial update without the keys untouched', () => {
    expect(toPublicUser({ id: 'user-1', balance: 5 })).toEqual({
      id: 'user-1',
      balance: 5,
    })
  })
})

describe('user objects built from a users row', () => {
  it('convertUser never carries the admin-only keys', () => {
    const user = convertUser(legacyRow)
    expectNoAdminOnlyKeys(user)
    // The rest of the row still comes through.
    expect(user.id).toBe('user-1')
    expect(user.username).toBe('alice')
    expect(user.bio).toBe('hello')
    expect(user.bonusEligibility).toBe('requires_verification')
    expect(user.balance).toBe(100)
  })

  it('convertUser handles a row with no data', () => {
    const user = convertUser({
      ...legacyRow,
      data: null,
    } as unknown as Row<'users'>)
    expect(user.id).toBe('user-1')
    expectNoAdminOnlyKeys(user)
  })

  it('toUserAPIResponse drops them from a user object that still has them', () => {
    const tainted = { id: 'user-1', username: 'alice', ...legacyData }
    const response = toUserAPIResponse(tainted as unknown as User)
    expectNoAdminOnlyKeys(response)
    expect(response.url).toContain('/alice')
    expect(response.bonusEligibility).toBe('requires_verification')
  })
})

describe('reading a stored note', () => {
  it('reads both values from the keys under users.data', () => {
    expect(userAdminNoteFromLegacyData(legacyData)).toEqual({
      verificationFlagReason: 'suspected alt of @other-user',
      previousBonusEligibility: 'ineligible',
    })
  })

  it('reads both values from a table row', () => {
    expect(
      userAdminNoteFromRow({
        verification_flag_reason: 'manual review',
        previous_bonus_eligibility: 'verified',
      })
    ).toEqual({
      verificationFlagReason: 'manual review',
      previousBonusEligibility: 'verified',
    })
  })

  it('is empty when nothing is stored', () => {
    for (const data of [undefined, null, {}, 'text', 5, { bio: 'hi' }])
      expect(userAdminNoteFromLegacyData(data)).toEqual({})
    expect(userAdminNoteFromRow(null)).toEqual({})
    expect(userAdminNoteFromRow(undefined)).toEqual({})
    expect(
      userAdminNoteFromRow({
        verification_flag_reason: null,
        previous_bonus_eligibility: null,
      })
    ).toEqual({})
  })

  it('treats a key that holds null as no value', () => {
    expect(
      userAdminNoteFromLegacyData({
        verificationFlagReason: null,
        previousBonusEligibility: null,
      })
    ).toEqual({})
  })

  it('keeps an empty reason: it is a value an admin can give', () => {
    const fromData = userAdminNoteFromLegacyData({ verificationFlagReason: '' })
    expect(fromData).toEqual({ verificationFlagReason: '' })
    expect(isEmptyUserAdminNote(fromData)).toBe(false)
    expect(
      userAdminNoteFromRow({
        verification_flag_reason: '',
        previous_bonus_eligibility: null,
      })
    ).toEqual({ verificationFlagReason: '' })
  })

  it('keeps a snapshot that is not a known state instead of dropping it', () => {
    for (const odd of ['requires_verification', 'bogus', '']) {
      const note = userAdminNoteFromLegacyData({
        previousBonusEligibility: odd,
      })
      expect(note).toEqual({ previousBonusEligibility: odd })
      expect(
        userAdminNoteFromRow({
          verification_flag_reason: null,
          previous_bonus_eligibility: odd,
        })
      ).toEqual(note)
    }
  })

  it('keeps a value that is not text as its JSON text', () => {
    expect(
      userAdminNoteFromLegacyData({
        verificationFlagReason: 7,
        previousBonusEligibility: true,
      })
    ).toEqual({ verificationFlagReason: '7', previousBonusEligibility: 'true' })
  })
})

describe('what clearing a flag restores', () => {
  it.each(['verified', 'grandfathered', 'eligible', 'ineligible'] as const)(
    'restores %s',
    (state) => {
      const note = { previousBonusEligibility: state }
      expect(getRestorableSnapshot(note)).toBe(state)
      expect(hasUnrestorableSnapshot(note)).toBe(false)
    }
  )

  it('restores nothing, and says so, when there is no snapshot', () => {
    expect(getRestorableSnapshot({})).toBeUndefined()
    expect(hasUnrestorableSnapshot({})).toBe(false)
    expect(hasUnrestorableSnapshot({ verificationFlagReason: 'x' })).toBe(false)
  })

  it.each(['requires_verification', 'bogus', ''])(
    'does not pass off the unknown snapshot %p as "no snapshot"',
    (odd) => {
      const note = { previousBonusEligibility: odd }
      expect(getRestorableSnapshot(note)).toBeUndefined()
      expect(hasUnrestorableSnapshot(note)).toBe(true)
    }
  )
})

describe('flagging for verification', () => {
  it('snapshots the state the flag covers, with the reason', () => {
    for (const prior of [
      'verified',
      'grandfathered',
      'eligible',
      'ineligible',
    ] as const) {
      expect(getAdminNoteOnFlag({}, prior, 'suspected alt')).toEqual({
        verificationFlagReason: 'suspected alt',
        previousBonusEligibility: prior,
      })
    }
  })

  it('stores no snapshot for a user who had no eligibility set', () => {
    for (const unset of [undefined, null])
      expect(getAdminNoteOnFlag({}, unset, 'manual review')).toEqual({
        verificationFlagReason: 'manual review',
      })
  })

  it('clears a stale snapshot when the prior state is unset', () => {
    // Otherwise a later "clear flag" would resurrect the old 'ineligible'.
    expect(
      getAdminNoteOnFlag(
        { previousBonusEligibility: 'ineligible' },
        undefined,
        undefined
      )
    ).toEqual({})
  })

  it('keeps the snapshot when the user is already flagged', () => {
    expect(
      getAdminNoteOnFlag(
        {
          verificationFlagReason: 'first reason',
          previousBonusEligibility: 'ineligible',
        },
        'requires_verification',
        'second reason'
      )
    ).toEqual({
      verificationFlagReason: 'second reason',
      previousBonusEligibility: 'ineligible',
    })
  })

  it('keeps the existing reason when none is given', () => {
    expect(
      getAdminNoteOnFlag(
        { verificationFlagReason: 'earlier (outdated)' },
        'verified',
        undefined
      )
    ).toEqual({
      verificationFlagReason: 'earlier (outdated)',
      previousBonusEligibility: 'verified',
    })
  })

  it('stores an empty reason when the admin gives one', () => {
    expect(
      getAdminNoteOnFlag({ verificationFlagReason: 'earlier' }, 'verified', '')
    ).toEqual({
      verificationFlagReason: '',
      previousBonusEligibility: 'verified',
    })
  })

  it('never stores the flag state itself as the snapshot', () => {
    const note = getAdminNoteOnFlag({}, 'requires_verification', 'again')
    expect(note.previousBonusEligibility).toBeUndefined()
  })
})

describe('a flag that is resolved', () => {
  it('drops the snapshot and marks the reason outdated', () => {
    expect(
      getAdminNoteOnFlagResolved({
        verificationFlagReason: 'suspected alt',
        previousBonusEligibility: 'ineligible',
      })
    ).toEqual({ verificationFlagReason: 'suspected alt (outdated)' })
  })

  it('does not mark a reason outdated twice', () => {
    expect(markFlagReasonOutdated('x (outdated)')).toBe('x (outdated)')
    expect(
      getAdminNoteOnFlagResolved({ verificationFlagReason: 'x (outdated)' })
    ).toEqual({ verificationFlagReason: 'x (outdated)' })
  })

  it('leaves an empty reason as it is', () => {
    expect(
      getAdminNoteOnFlagResolved({
        verificationFlagReason: '',
        previousBonusEligibility: 'verified',
      })
    ).toEqual({ verificationFlagReason: '' })
  })

  it('leaves nothing when there was no reason', () => {
    const note = getAdminNoteOnFlagResolved({
      previousBonusEligibility: 'verified',
    })
    expect(note).toEqual({})
    expect(isEmptyUserAdminNote(note)).toBe(true)
  })
})

describe('keepsBonusBlockOnApproval', () => {
  it('keeps a current bonus block', () => {
    expect(keepsBonusBlockOnApproval('ineligible', {})).toBe(true)
  })

  it('keeps a bonus block that sits under an admin flag', () => {
    expect(
      keepsBonusBlockOnApproval('requires_verification', {
        previousBonusEligibility: 'ineligible',
      })
    ).toBe(true)
  })

  it('lets approval clear a flag over any other state', () => {
    expect(keepsBonusBlockOnApproval('requires_verification', {})).toBe(false)
    expect(
      keepsBonusBlockOnApproval('requires_verification', {
        previousBonusEligibility: 'verified',
      })
    ).toBe(false)
  })

  it('ignores a leftover snapshot on a user who is not flagged', () => {
    for (const state of [
      undefined,
      null,
      'verified',
      'grandfathered',
      'eligible',
    ] as const) {
      expect(
        keepsBonusBlockOnApproval(state, {
          previousBonusEligibility: 'ineligible',
        })
      ).toBe(false)
    }
  })
})
