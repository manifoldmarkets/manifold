// Extending a closed market starts its close reminders over. The close and
// update endpoints and the hourly reminder job are real; the market is held here.
import type { Contract } from 'common/contract'
import { DAY_MS, HOUR_MS } from 'common/util/time'

let market: Contract
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({
    map: async () => ((market.closeTime ?? 0) < Date.now() ? [market] : []),
    tx: async (run: (tx: unknown) => Promise<void>) => run({}),
  }),
}))
jest.mock('shared/utils', () => ({
  isProd: () => true,
  log: jest.fn(),
  getContract: jest.fn(async () => market),
  getUserAndPrivateUserOrThrow: async (id: string) => ({
    user: { id },
    privateUser: { id },
  }),
  revalidateContractStaticProps: jest.fn(),
  sanitizeJsonContent: (content: unknown) => content,
}))
jest.mock('shared/supabase/contracts', () => ({
  updateContract: jest.fn(async (_pg, _id, update) => {
    market = { ...market, ...update }
  }),
}))
jest.mock('shared/create-notification', () => ({
  createMarketClosedNotification: jest.fn(),
}))
jest.mock('shared/analytics', () => ({ trackPublicEvent: jest.fn() }))
jest.mock('shared/audit-events', () => ({ trackAuditEvent: jest.fn() }))
jest.mock('shared/record-contract-edit', () => ({
  recordContractEdit: jest.fn(),
}))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))
jest.mock('api/helpers/endpoint', () => ({
  ...jest.requireActual('common/api/utils'),
  requireSignedInSession: jest.fn(),
}))

import { closeMarket } from 'api/close-market'
import { updateMarket } from 'api/update-market'
import { sendMarketCloseEmails } from 'scheduler/jobs/send-market-close-emails'
import { createMarketClosedNotification } from 'shared/create-notification'

const START = Date.UTC(2026, 0, 1)
const creator = { uid: 'ann' } as never
const edit = (closeTime: number) =>
  updateMarket({ contractId: 'm', closeTime }, creator, {} as never)
const close = (closeTime?: number) =>
  closeMarket({ contractId: 'm', closeTime }, creator, {} as never)

// Runs the hourly job until `end`; the hours after START a reminder went out.
const runUntil = async (end: number) => {
  const hours: number[] = []
  for (; Date.now() < end; jest.advanceTimersByTime(HOUR_MS)) {
    jest.mocked(createMarketClosedNotification).mockClear()
    await sendMarketCloseEmails()
    if (jest.mocked(createMarketClosedNotification).mock.calls.length)
      hours.push((Date.now() - START) / HOUR_MS)
  }
  return hours
}
const day = (n: number) => START + n * DAY_MS

beforeEach(() => {
  jest.useFakeTimers({ now: START })
  market = {
    id: 'm',
    creatorId: 'ann',
    outcomeType: 'BINARY',
    // Just closed, so that the first run sends the first reminder.
    closeTime: START - 1,
  } as Contract
})
afterEach(() => jest.useRealTimers())

it.each([
  ['update', edit],
  ['close', close],
])('reminds again from the new close time (%s)', async (_name, move) => {
  expect(await runUntil(day(12))).toEqual([0, 5 * 24, 10 * 24])

  await move(day(20) - 1)
  expect(await runUntil(day(31))).toEqual([20 * 24, 25 * 24, 30 * 24])
})

it('sends one reminder when an extended market is then closed early', async () => {
  await runUntil(day(12))
  await edit(day(100))
  await runUntil(day(13))

  await close()
  expect(await runUntil(day(17))).toEqual([13 * 24 + 1])
})

it('sends at most one reminder when the close time moves earlier', async () => {
  await runUntil(day(1))

  await edit(day(-19))
  expect(await runUntil(day(5))).toEqual([24])
})
