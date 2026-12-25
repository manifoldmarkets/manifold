// Which resolved markets offer Unresolve. From web/:
//   node -r ./test-register.cjs --test components/contract/unresolve-button.test.tsx
import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Contract } from 'common/contract'
import { restoreModules, standIn } from 'web/lib/native/test-page'

// As the app does when it starts.
dayjs.extend(utc)

let DangerZone: typeof import('./danger-zone').DangerZone
let userId: string
let staff: boolean

before(async () => {
  standIn({
    'web/hooks/use-user': { useUser: () => ({ id: userId }) },
    'web/hooks/use-admin': {
      useAdmin: () => false,
      useTrusted: () => staff,
      useSweepstakesTrusted: () => false,
    },
    'web/components/buttons/delete-market-button': {
      DeleteMarketButton: () => 'Delete',
    },
    'web/components/buttons/unresolve-button': {
      UnresolveButton: () => 'Unresolve',
    },
  })
  DangerZone = (await import('./danger-zone')).DangerZone
})
after(restoreModules)
beforeEach(() => {
  userId = 'me'
  staff = false
})

const offers = (market: object) => {
  const contract = {
    creatorId: 'me',
    // Not by the creator, so nobody is asked for a review.
    resolverId: 'other',
    isResolved: true,
    resolution: 'YES',
    resolutionTime: Date.now() - 60_000,
    uniqueBettorCount: 5,
    token: 'MANA',
    ...market,
  } as unknown as Contract
  const nothing = () => undefined
  const html = renderToStaticMarkup(
    <DangerZone
      contract={contract}
      showResolver={false}
      setShowResolver={nothing}
      showUnresolver={false}
      setShowUnresolver={nothing}
      showReview={false}
      setShowReview={nothing}
      userHasBet={false}
    />
  )
  return html.replace(/<[^>]*>/g, '')
}

const multi = { mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: true }
const markets = {
  'yes/no': { outcomeType: 'BINARY', mechanism: 'cpmm-1' },
  stock: { outcomeType: 'STONK', mechanism: 'cpmm-1' },
  number: { outcomeType: 'PSEUDO_NUMERIC', mechanism: 'cpmm-1' },
  'multiple choice': { ...multi, outcomeType: 'MULTIPLE_CHOICE' },
  'number ranges': { ...multi, outcomeType: 'MULTI_NUMERIC' },
  dates: { ...multi, outcomeType: 'DATE', mechanism: 'cpmm-multi-2' },
}
// The server refuses these: see verifyUserCanUnresolve in unresolve.ts.
const refused = {
  bounty: { outcomeType: 'BOUNTIED_QUESTION', mechanism: 'none' },
  poll: { outcomeType: 'POLL', mechanism: 'none' },
  perp: { outcomeType: 'PERP', mechanism: 'perp' },
}

test('the creator can unresolve a market they just resolved', () => {
  for (const [name, market] of Object.entries(markets))
    assert.equal(offers(market), 'Unresolve', name)
  assert.equal(offers({ ...markets['yes/no'], resolutionTime: 1 }), '')
})

test('a moderator can unresolve it later too', () => {
  userId = 'mod'
  staff = true
  for (const [name, market] of Object.entries(markets))
    assert.equal(offers({ ...market, resolutionTime: 1 }), 'Unresolve', name)
})

test('what the server cannot unresolve does not offer it', () => {
  for (const [name, market] of Object.entries(refused)) {
    userId = 'me'
    staff = false
    assert.equal(offers(market), '', name)
    userId = 'mod'
    staff = true
    assert.equal(offers(market), '', `${name}, as a moderator`)
  }
})

test('answers that resolve one by one keep their own button', () => {
  const market = {
    ...markets['multiple choice'],
    shouldAnswersSumToOne: false,
    answers: [{ id: 'a', resolution: 'YES' }, { id: 'b' }],
  }
  assert.equal(offers(market), 'Unresolve')
})
