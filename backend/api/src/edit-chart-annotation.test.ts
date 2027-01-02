import { readFileSync } from 'fs'
import { join } from 'path'
import type { ChartAnnotation } from 'common/supabase/chart-annotations'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  getContractSupabase,
  getUser,
  revalidateContractStaticProps,
} from 'shared/utils'
import { getActiveUserBans } from 'api/helpers/rate-limit'
import { broadcastChartAnnotationChange } from 'shared/websockets/helpers'
import { createchartannotation } from './create-chart-annotation'
import { deletechartannotation } from './delete-chart-annotation'
import { editChartAnnotation } from './edit-chart-annotation'

jest.mock('api/helpers/endpoint', () => ({
  authEndpoint: (handler: unknown) => handler,
  APIError: jest.requireActual('common/api/utils').APIError,
  validate: (schema: { parse: (body: unknown) => unknown }, body: unknown) =>
    schema.parse(body),
  // Keys against sessions: staff-overrides.test.ts.
  requireSignedInSession: jest.fn(),
  requireSessionIfStaff: jest.fn(),
}))
jest.mock('shared/supabase/contract-comments', () => ({
  getComment: jest.fn(),
}))
jest.mock('api/helpers/rate-limit', () => ({
  getActiveUserBans: jest.fn(async () => []),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getContractSupabase: jest.fn(async () => ({
    id: 'm',
    creatorId: 'owner',
    createdTime: 1000,
    answers: [{ id: 'answer', createdTime: 1250 }],
  })),
  getUser: jest.fn(async () => ({ id: 'owner' })),
  log: jest.fn(),
  revalidateContractStaticProps: jest.fn(),
}))
jest.mock('shared/websockets/helpers', () => ({
  broadcastChartAnnotationChange: jest.fn(),
  broadcastNewChartAnnotation: jest.fn(),
}))

jest.setTimeout(60000)
// Do not import the WASM library's browser declarations into the API build.
type TestDB = {
  query<T>(statement: string, params?: unknown[]): Promise<{ rows: T[] }>
  exec(statement: string): Promise<unknown>
  close(): Promise<void>
}
const { PGlite } = jest.requireActual<{
  PGlite: new (config: { parsers: Record<number, NumberConstructor> }) => TestDB
}>('@electric-sql/pglite')
let db: TestDB
const edit = editChartAnnotation as unknown as (
  req: { body: unknown },
  auth: { uid: string }
) => Promise<{ annotation: ChartAnnotation }>
const author = { uid: 'owner' }
const body = { id: 1, eventTime: 2200, text: '  Corrected  ', probChange: null }

beforeAll(async () => {
  db = new PGlite({ parsers: { 20: Number, 1700: Number } })
  const ddl = readFileSync(
    join(__dirname, '../../supabase/chart_annotations.sql'),
    'utf8'
  )
  await db.exec(ddl.split('-- Row Level Security')[0])
  await db.exec(
    "create table contracts (id text primary key, creator_id text); insert into contracts values ('m', 'owner')"
  )
  const client = {
    none: async (sql: string, params: unknown[]) => {
      await db.query(sql, params)
    },
    oneOrNone: async (sql: string, params: unknown[]) =>
      (await db.query<ChartAnnotation>(sql, params)).rows[0] ?? null,
  }
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
})
beforeEach(async () => {
  jest.clearAllMocks()
  await db.exec(`truncate chart_annotations restart identity;
    insert into chart_annotations (contract_id,creator_id,creator_name,creator_username,creator_avatar_url,
      answer_id,event_time,prob_change,text,up_votes,comment_id,user_id) values
      ('m','owner','Owner','owner','','answer',1300,0.15,'Original',5,null,null),
      ('m','owner','Owner','owner','',null,1350,null,'Comment',0,'c','someone');`)
})
afterAll(async () => {
  await db?.close()
})
test('retimes one note in place and refreshes its market', async () => {
  const { annotation } = await edit({ body }, author)
  expect(annotation).toMatchObject({
    id: 1,
    contract_id: 'm',
    creator_id: 'owner',
    answer_id: 'answer',
    up_votes: 5,
    text: 'Corrected',
    event_time: 2200,
    prob_change: null,
  })
  expect(
    (await db.query('select id from chart_annotations')).rows
  ).toHaveLength(2)
  expect(broadcastChartAnnotationChange).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'm' }),
    { annotation }
  )
  expect(revalidateContractStaticProps).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'm' })
  )
})
test('an answer note starts at the exact answer creation time', async () => {
  await expect(
    edit({ body: { ...body, eventTime: 1249 } }, author)
  ).rejects.toMatchObject({ code: 400 })
  expect(broadcastChartAnnotationChange).not.toHaveBeenCalled()
  const { annotation } = await edit(
    { body: { ...body, eventTime: 1250 } },
    author
  )
  expect(annotation.event_time).toBe(1250)
})
test('an unavailable answer cannot be retimed against the market clock', async () => {
  await db.exec("update chart_annotations set answer_id='other' where id=1")
  await expect(edit({ body }, author)).rejects.toMatchObject({ code: 400 })
})
test('new notes cannot predate their answer either', async () => {
  const create = createchartannotation as unknown as typeof edit
  await expect(
    create(
      {
        body: {
          contractId: 'm',
          answerId: 'answer',
          eventTime: 1249,
          text: 'Test',
        },
      },
      author
    )
  ).rejects.toMatchObject({ code: 400 })
})
test('linked comments can be retimed without changing text or attribution', async () => {
  await expect(
    edit({ body: { ...body, id: 2 } }, author)
  ).rejects.toMatchObject({ code: 400 })
  const { annotation } = await edit(
    { body: { id: 2, eventTime: 2300, probChange: -0.2 } },
    author
  )
  expect(annotation).toMatchObject({
    id: 2,
    user_id: 'someone',
    text: 'Comment',
    comment_id: 'c',
    event_time: 2300,
    prob_change: -0.2,
  })
})
test('an unrelated user cannot edit a marker', async () => {
  await expect(edit({ body }, { uid: 'other' })).rejects.toMatchObject({
    code: 403,
  })
  expect(broadcastChartAnnotationChange).not.toHaveBeenCalled()
})
test.each(['posting', 'marketControl'] as const)(
  'a %s ban prevents public edits',
  async (ban_type) => {
    jest.mocked(getActiveUserBans).mockResolvedValueOnce([
      {
        id: 1,
        user_id: author.uid,
        ban_type,
        reason: null,
        created_at: new Date().toISOString(),
        created_by: null,
        end_time: null,
        ended_by: null,
        ended_at: null,
      },
    ])
    await expect(edit({ body }, author)).rejects.toMatchObject({ code: 403 })
    expect(broadcastChartAnnotationChange).not.toHaveBeenCalled()
    expect(
      (await db.query('select text from chart_annotations where id=1')).rows[0]
    ).toEqual({ text: 'Original' })
  }
)
test.each([{ userDeleted: true }, { isBannedFromPosting: true }])(
  'an ineligible account cannot edit %j',
  async (fields) => {
    const user = await getUser(author.uid)
    jest.mocked(getUser).mockResolvedValueOnce({ ...user!, ...fields })
    await expect(edit({ body }, author)).rejects.toMatchObject({ code: 403 })
  }
)
test('a non-creator without moderator permissions cannot create notes', async () => {
  const create = createchartannotation as unknown as (
    req: { body: unknown },
    auth: { uid: string }
  ) => Promise<unknown>
  await expect(
    create(
      { body: { contractId: 'm', eventTime: 1300, text: 'Test' } },
      { uid: 'other' }
    )
  ).rejects.toMatchObject({ code: 403 })
  expect(revalidateContractStaticProps).not.toHaveBeenCalled()
})
test('a removed moderator cannot keep editing an old note', async () => {
  const contract = await getContractSupabase('m')
  jest
    .mocked(getContractSupabase)
    .mockResolvedValueOnce({ ...contract!, creatorId: 'someone' })
  await expect(edit({ body }, author)).rejects.toMatchObject({ code: 403 })
})
test('a deleted market cannot receive public edits', async () => {
  const contract = await getContractSupabase('m')
  jest
    .mocked(getContractSupabase)
    .mockResolvedValueOnce({ ...contract!, deleted: true })
  await expect(edit({ body }, author)).rejects.toMatchObject({ code: 404 })
})
test.each([
  { id: 99 },
  { eventTime: 999 },
  { eventTime: Date.now() + 3600000 },
  { eventTime: 1.5 },
  { text: ' ' },
  { creator_id: 'other' },
  { probChange: 1.1 },
])('rejects %j without changing a row', async (patch) => {
  await expect(edit({ body: { ...body, ...patch } }, author)).rejects.toThrow()
  expect(broadcastChartAnnotationChange).not.toHaveBeenCalled()
  expect(
    (await db.query('select text from chart_annotations where id=1')).rows[0]
  ).toEqual({ text: 'Original' })
})
test('deleting an authored note removes it and revalidates the right market', async () => {
  const remove = deletechartannotation as unknown as (
    req: { body: { id: number } },
    auth: { uid: string }
  ) => Promise<unknown>
  const req = { body: { id: 1 } }
  await expect(remove(req, { uid: 'other' })).rejects.toMatchObject({
    code: 403,
  })
  await remove(req, author)
  expect(broadcastChartAnnotationChange).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'm' }),
    { deletedId: 1 }
  )
  expect((await db.query('select id from chart_annotations')).rows).toEqual([
    { id: 2 },
  ])
  expect(revalidateContractStaticProps).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'm' })
  )
  await expect(remove(req, author)).rejects.toMatchObject({ code: 404 })
})
