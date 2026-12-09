import {
  BAN_ACTIONS,
  BanAction,
  getBanBlockingAction,
  getBanTypesForAction,
} from './ban-utils'
import { BANNED_TRADING_USER_IDS } from './envs/constants'
import { BanType, UserBan } from './user'

const USER = { id: 'user-1' }
const ban = (ban_type: BanType, fields: Partial<UserBan> = {}): UserBan => ({
  id: 1,
  user_id: USER.id,
  ban_type,
  reason: null,
  created_at: new Date().toISOString(),
  created_by: 'mod',
  end_time: null,
  ended_by: null,
  ended_at: null,
  ...fields,
})
const BLOCKING_TYPES: BanType[] = ['posting', 'marketControl', 'trading']
const ALL_TYPES: BanType[] = [...BLOCKING_TYPES, 'purchase', 'modAlert']

describe('getBanTypesForAction', () => {
  it.each(BAN_ACTIONS)(
    '%s is blocked by at least one kind of ban',
    (action) => {
      expect(getBanTypesForAction(action).length).toBeGreaterThan(0)
    }
  )

  it('maps the actions the API checks to the kinds the ban docs give them', () => {
    const expected: Partial<Record<BanAction, BanType[]>> = {
      comment: ['posting'],
      post: ['posting'],
      message: ['posting'],
      updateMarket: ['marketControl'],
      hideComment: ['marketControl'],
      pinComment: ['marketControl'],
      addTopic: ['marketControl'],
      trade: ['trading'],
      addLiquidity: ['trading'],
      managram: ['posting', 'trading'],
      purchase: ['purchase'],
    }
    for (const [action, types] of Object.entries(expected)) {
      expect(getBanTypesForAction(action as BanAction)).toEqual(types)
    }
  })

  it('never has a mod alert block anything', () => {
    for (const action of BAN_ACTIONS) {
      expect(getBanTypesForAction(action)).not.toContain('modAlert')
    }
  })

  it('rejects unknown action names at compile time and returns an empty list at runtime', () => {
    // @ts-expect-error Unknown action names are outside BanAction.
    expect(getBanTypesForAction('notAnAction')).toEqual([])
  })
})

describe('getBanBlockingAction', () => {
  it.each(BAN_ACTIONS)(
    '%s: blocked by each kind of ban that covers it, and by no other',
    (action) => {
      const covering = getBanTypesForAction(action)
      for (const type of ALL_TYPES) {
        const blocked = getBanBlockingAction(action, USER, [ban(type)])
        if (covering.includes(type)) {
          expect(blocked).toEqual({ banType: type, reason: undefined })
        } else {
          expect(blocked).toBeUndefined()
        }
      }
      expect(getBanBlockingAction(action, USER, [])).toBeUndefined()
    }
  )

  it('passes on the reason the mod gave', () => {
    expect(
      getBanBlockingAction('comment', USER, [
        ban('posting', { reason: 'spam' }),
      ])
    ).toEqual({ banType: 'posting', reason: 'spam' })
  })

  it('ignores a ban that was lifted or has run out, and keeps one still running', () => {
    const lifted = ban('trading', { ended_at: new Date().toISOString() })
    const over = ban('trading', {
      end_time: new Date(Date.now() - 60_000).toISOString(),
    })
    const running = ban('trading', {
      end_time: new Date(Date.now() + 60_000).toISOString(),
    })
    expect(getBanBlockingAction('trade', USER, [lifted, over])).toBeUndefined()
    expect(
      getBanBlockingAction('trade', USER, [lifted, over, running])
    ).toMatchObject({ banType: 'trading' })
  })

  describe('the older isBannedFromPosting flag', () => {
    const flagged = { ...USER, isBannedFromPosting: true }

    it.each(BAN_ACTIONS)(
      '%s: blocked exactly when a posting ban would',
      (action) => {
        const blocked = getBanBlockingAction(action, flagged, [])
        if (getBanTypesForAction(action).includes('posting')) {
          expect(blocked).toEqual({ banType: 'posting' })
        } else {
          expect(blocked).toBeUndefined()
        }
      }
    )

    it('blocks commenting, posting and messaging, and not a plain trade or market edit', () => {
      for (const action of [
        'comment',
        'post',
        'message',
        'editComment',
      ] as const)
        expect(getBanBlockingAction(action, flagged, [])).toBeDefined()
      for (const action of ['trade', 'updateMarket', 'hideComment'] as const)
        expect(getBanBlockingAction(action, flagged, [])).toBeUndefined()
    })

    it('does nothing when it is false or absent', () => {
      for (const user of [USER, { ...USER, isBannedFromPosting: false }])
        expect(getBanBlockingAction('comment', user, [])).toBeUndefined()
    })
  })

  describe('the fixed list of accounts barred from trading', () => {
    const listed = { id: BANNED_TRADING_USER_IDS[0] }

    it('has someone on it', () => {
      expect(typeof listed.id).toBe('string')
    })

    it.each(BAN_ACTIONS)(
      '%s: blocked exactly when a trading ban would',
      (action) => {
        const blocked = getBanBlockingAction(action, listed, [])
        if (getBanTypesForAction(action).includes('trading')) {
          expect(blocked).toEqual({ banType: 'trading' })
        } else {
          expect(blocked).toBeUndefined()
        }
      }
    )

    it('does not touch anyone else', () => {
      expect(getBanBlockingAction('trade', USER, [])).toBeUndefined()
    })
  })
})
