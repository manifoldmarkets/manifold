import { API, ValidatedAPIParams } from 'common/api/schema'
import { PerpContract } from 'common/contract'
import {
  ENV,
  ENV_CONFIG,
  isHouseApiKeyAccountId,
  MOD_IDS,
} from 'common/envs/constants'
import { MNX_CREATOR_IDS } from 'common/perps/creator-accounts'
import { MNX_INSTRUMENTS } from 'common/perps/mnx'
import { recordContractEdit } from '../record-contract-edit'
import { broadcastContractUpdate, updateContract } from '../supabase/contracts'
import { getContract } from '../utils'

// Exercise the API handler through the shared test runner, as the preflight
// tests exercise scripts. Request validation and permission checks are real;
// persistence, rich-text sanitizing, and the HTTP wrapper are mocked.
jest.mock('api/helpers/endpoint', () => {
  const { APIError } = jest.requireActual('common/api/utils')
  return {
    APIError,
    requireSignedInSession: (
      auth: { creds?: { kind: string } },
      action: string
    ) => {
      if (auth.creds?.kind !== 'jwt')
        throw new APIError(403, `Sign in on the website to ${action}.`)
    },
  }
})
jest.mock('../../../api/src/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))
jest.mock('../analytics', () => ({ trackPublicEvent: jest.fn() }))
jest.mock('../audit-events', () => ({ trackAuditEvent: jest.fn() }))
jest.mock('../record-contract-edit', () => ({ recordContractEdit: jest.fn() }))
jest.mock('../supabase/contracts', () => ({
  updateContract: jest.fn(),
  broadcastContractUpdate: jest.fn(),
  updateContractNativeColumns: jest.fn(),
}))
jest.mock('../utils', () => ({
  getContract: jest.fn(),
  sanitizeJsonContent: (content: unknown) => content,
  revalidateContractStaticProps: jest.fn(),
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
// A visibility change reads the row again under a lock, in a transaction.
const mockTx = { one: jest.fn() }
const mockPg = {
  tx: async (fn: (tx: typeof mockTx) => unknown) => fn(mockTx),
}
jest.mock('../supabase/init', () => ({
  createSupabaseDirectClient: () => mockPg,
  pgp: jest.requireActual('pg-promise')(),
}))

const { updateMarket } = jest.requireActual(
  '../../../api/src/update-market'
) as {
  updateMarket: (
    body: ValidatedAPIParams<'market/:contractId/update'>,
    auth: { uid: string; creds: { kind: 'jwt' | 'key' } }
  ) => Promise<{ result: { success: boolean }; continue: () => Promise<void> }>
}
const mnxId = 'mnx-partner'
const description = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'MNX mark price.' }] },
  ],
}
const ids = { ...MNX_CREATOR_IDS }
let contract: PerpContract

beforeEach(() => {
  jest.clearAllMocks()
  MNX_CREATOR_IDS[ENV] = mnxId
  contract = {
    id: 'mnx-market',
    creatorId: mnxId,
    creatorUsername: 'RenamedPartner',
    mechanism: 'perp',
    outcomeType: 'PERP',
    oracleFeedId: MNX_INSTRUMENTS[0].feedId,
    ticker: MNX_INSTRUMENTS[0].symbol,
    question: MNX_INSTRUMENTS[0].question,
  } as PerpContract
  jest.mocked(getContract).mockImplementation(async () => contract)
  mockTx.one.mockImplementation(async () => ({
    visibility: contract.visibility ?? 'public',
    unlisted_by_id: contract.unlistedById ?? null,
  }))
})
afterEach(() => Object.assign(MNX_CREATOR_IDS, ids))

const edit = async (
  fields: Omit<ValidatedAPIParams<'market/:contractId/update'>, 'contractId'>,
  userId = mnxId,
  kind: 'jwt' | 'key' = 'jwt'
) =>
  updateMarket(
    API['market/:contractId/update'].props.parse({
      contractId: contract.id,
      ...fields,
    }),
    { uid: userId, creds: { kind } }
  )

it.each([
  ['deleted market', { visibility: 'public' as const }, true],
  ['ticker', { ticker: 'NEW' }, false],
  ['home page ranking', { homePageScoreAdjustment: null }, false],
  ['betting ban reversal', { creatorBannedFromBetting: false }, false],
] as const)(
  'requires a session even for the owner: %s',
  async (_, fields, deleted) => {
    const admin = ENV_CONFIG.adminIds[0]
    contract = { ...contract, creatorId: admin, deleted, oracleFeedId: 'test' }
    await expect(edit(fields, admin, 'key')).rejects.toMatchObject({
      code: 403,
    })
    expect(updateContract).not.toHaveBeenCalled()
    await edit(fields, admin)
    expect(updateContract).toHaveBeenCalledTimes(1)
  }
)

describe('market visibility', () => {
  beforeEach(() => {
    contract.visibility = 'unlisted'
    contract.unlistedById = MOD_IDS[0]
  })

  it.each(['key', 'jwt'] as const)(
    'blocks the creator from reversing a moderator unlist with a %s',
    async (kind) => {
      await expect(
        edit({ visibility: 'public' }, mnxId, kind)
      ).rejects.toMatchObject({
        code: 403,
        message: expect.stringContaining('moderator or admin'),
      })
      expect(updateContract).not.toHaveBeenCalled()
    }
  )

  it('lets another signed-in moderator relist the market', async () => {
    jest.mocked(updateContract).mockResolvedValue(contract)
    await edit({ visibility: 'public' }, MOD_IDS[1])
    expect(updateContract).toHaveBeenCalledWith(
      mockTx,
      contract.id,
      expect.objectContaining({ visibility: 'public' }),
      { broadcast: false }
    )
    expect(broadcastContractUpdate).toHaveBeenCalledWith(
      contract,
      expect.objectContaining({ visibility: 'public' })
    )
  })

  it('requires a session even when a house account owns the market', async () => {
    const house = ENV_CONFIG.adminIds.find(isHouseApiKeyAccountId)!
    contract.creatorId = house
    await expect(
      edit({ visibility: 'public' }, house, 'key')
    ).rejects.toMatchObject({
      code: 403,
      message: expect.stringContaining('Sign in on the website'),
    })
    expect(updateContract).not.toHaveBeenCalled()
    await edit({ visibility: 'public' }, house)
    expect(updateContract).toHaveBeenCalledTimes(1)
  })

  it.each([mnxId, undefined])(
    'lets the creator key publish when unlistedById is %s',
    async (unlistedById) => {
      contract.unlistedById = unlistedById
      await edit({ visibility: 'public' }, mnxId, 'key')
      expect(updateContract).toHaveBeenCalledWith(
        mockTx,
        contract.id,
        expect.objectContaining({ visibility: 'public' }),
        { broadcast: false }
      )
    }
  )

  it('preserves the moderator ID on a redundant creator unlist', async () => {
    await edit({ visibility: 'unlisted' }, mnxId, 'key')
    expect(jest.mocked(updateContract).mock.calls[0][2]).not.toHaveProperty(
      'unlistedById'
    )
  })

  it('records a moderator who unlists a market its creator had unlisted', async () => {
    contract.unlistedById = mnxId
    jest.mocked(updateContract).mockResolvedValue(contract)
    await edit({ visibility: 'unlisted' }, MOD_IDS[1])
    expect(updateContract).toHaveBeenCalledWith(
      mockTx,
      contract.id,
      expect.objectContaining({
        visibility: 'unlisted',
        unlistedById: MOD_IDS[1],
      }),
      { broadcast: false }
    )
  })

  it('records the creator when their key unlists a public market', async () => {
    contract.visibility = 'public'
    await edit({ visibility: 'unlisted' }, mnxId, 'key')
    expect(updateContract).toHaveBeenCalledWith(
      mockTx,
      contract.id,
      expect.objectContaining({ visibility: 'unlisted', unlistedById: mnxId }),
      { broadcast: false }
    )
  })

  it('lets a moderator unlisting that lands first stand', async () => {
    // The creator's read saw a public market; the lock sees the mod's unlist.
    contract.visibility = 'public'
    mockTx.one.mockResolvedValue({
      visibility: 'unlisted',
      unlisted_by_id: MOD_IDS[0],
    })
    await expect(edit({ visibility: 'public' })).rejects.toMatchObject({
      code: 403,
      message: expect.stringContaining('moderator or admin'),
    })
    expect(updateContract).not.toHaveBeenCalled()
    expect(broadcastContractUpdate).not.toHaveBeenCalled()
  })

  it('keeps the first unlister when two unlistings overlap', async () => {
    contract.visibility = 'public'
    mockTx.one.mockResolvedValue({
      visibility: 'unlisted',
      unlisted_by_id: MOD_IDS[0],
    })
    await edit({ visibility: 'unlisted' }, mnxId, 'key')
    expect(jest.mocked(updateContract).mock.calls[0][2]).not.toHaveProperty(
      'unlistedById'
    )
  })
})

it('lets the pinned MNX owner edit title and description and records both edits', async () => {
  const result = await edit({
    question: 'Anthropic valuation',
    descriptionJson: JSON.stringify(description),
  })
  expect(result.result.success).toBe(true)
  expect(updateContract).toHaveBeenCalledWith(
    mockPg,
    contract.id,
    expect.objectContaining({
      question: 'Anthropic valuation',
      description,
    })
  )
  const patch = jest.mocked(updateContract).mock.calls[0][2]
  expect(patch).not.toHaveProperty('oracleFeedId')
  expect(patch).not.toHaveProperty('ticker')
  await result.continue()
  expect(recordContractEdit).toHaveBeenCalledWith(contract, mnxId, [
    'question',
    'description',
  ])
})

it('retains description-only editing through the existing creator API', async () => {
  await edit({ descriptionJson: JSON.stringify(description) })
  expect(updateContract).toHaveBeenCalledWith(
    mockPg,
    contract.id,
    expect.objectContaining({ description })
  )
})

it('lets an admin edit the display title of an MNX-owned market', async () => {
  await expect(
    edit({ question: 'Partner title' }, ENV_CONFIG.adminIds[0])
  ).resolves.toMatchObject({ result: { success: true } })
})

it("refuses an admin's API key editing someone else's market", async () => {
  await expect(
    edit({ question: 'Partner title' }, ENV_CONFIG.adminIds[0], 'key')
  ).rejects.toThrow('Sign in on the website')
  expect(updateContract).not.toHaveBeenCalled()
})

it('lets the MNX owner edit its own market with an API key', async () => {
  await expect(
    edit({ question: 'Anthropic valuation' }, mnxId, 'key')
  ).resolves.toMatchObject({ result: { success: true } })
})

it.each([
  { question: 'Unauthorized title' },
  { descriptionJson: JSON.stringify(description) },
])('refuses another user editing MNX copy: %j', async (fields) => {
  await expect(edit(fields, 'someone-else')).rejects.toThrow('admin or mod')
  expect(updateContract).not.toHaveBeenCalled()
})

it('does not grant MNX access to another owner’s market', async () => {
  contract.creatorId = 'another-owner'
  await expect(edit({ question: 'New title' })).rejects.toThrow('admin or mod')
  expect(updateContract).not.toHaveBeenCalled()
})

it.each([
  { creatorId: 'house', oracleFeedId: MNX_INSTRUMENTS[0].feedId },
  { creatorId: mnxId, oracleFeedId: 'btc-usd' },
])(
  'retains canonical titles outside MNX-owned MNX feeds: %j',
  async (fields) => {
    Object.assign(contract, fields)
    await expect(
      edit({ question: 'New title' }, ENV_CONFIG.adminIds[0])
    ).rejects.toThrow('The launch title')
    expect(updateContract).not.toHaveBeenCalled()
  }
)

it('does not grant title exceptions when the partner is unconfigured', async () => {
  MNX_CREATOR_IDS[ENV] = undefined
  await expect(edit({ question: 'New title' })).rejects.toThrow(
    'The launch title'
  )
  expect(updateContract).not.toHaveBeenCalled()
})

it('still refuses ticker changes by MNX', async () => {
  await expect(edit({ ticker: 'NEW' })).rejects.toThrow('Only admins')
  expect(updateContract).not.toHaveBeenCalled()
})

it('still rejects attempts to retarget the oracle feed', async () => {
  await expect(edit({ oracleFeedId: 'btc-usd' } as never)).rejects.toThrow()
  expect(updateContract).not.toHaveBeenCalled()
})
