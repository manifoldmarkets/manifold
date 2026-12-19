import { API } from './schema'
import { getBanTypesForAction } from '../ban-utils'
import { DAY_MS } from '../util/time'

describe('bonus bans', () => {
  const schema = API['ban-user'].props
  const request = { userId: 'user', bans: { bonus: true } }

  it('preserves permanent, temporary and removal requests', () => {
    const temporary = {
      ...request,
      unbanTimes: { bonus: Date.now() + DAY_MS },
    }
    const remove = { ...request, bans: { bonus: false } }
    for (const payload of [request, temporary, remove]) {
      expect(schema.parse(payload)).toEqual(payload)
    }
  })

  it.each([0, -1, 1, Number.MAX_SAFE_INTEGER])(
    'rejects invalid or past expiry %s',
    (bonus) => {
      expect(
        schema.safeParse({ ...request, unbanTimes: { bonus } }).success
      ).toBe(false)
    }
  )

  it('separates claims from posting, trading, purchasing and pinning', () => {
    expect(getBanTypesForAction('claimTrophy')).toEqual(['bonus'])
    expect(getBanTypesForAction('post')).toEqual(['posting'])
    expect(getBanTypesForAction('bet')).toEqual(['trading'])
    expect(getBanTypesForAction('purchase')).toEqual(['purchase'])
    expect(getBanTypesForAction('setShowcasePins')).toEqual(['posting'])
  })
})
