import { readFileSync } from 'fs'
import { join } from 'path'
import type { ChartAnnotation } from 'common/supabase/chart-annotations'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { revalidateContractStaticProps } from 'shared/utils'
import { broadcastNewChartAnnotation } from 'shared/websockets/helpers'
import { deletechartannotation } from './delete-chart-annotation'
import { editChartAnnotation } from './edit-chart-annotation'

jest.mock('api/helpers/endpoint', () => ({
  authEndpoint: (handler: unknown) => handler,
  APIError: jest.requireActual('common/api/utils').APIError,
  validate: (schema: { parse: (body: unknown) => unknown }, body: unknown) =>
    schema.parse(body),
}))
jest.mock('shared/helpers/auth', () => ({
  throwErrorIfNotMod: jest.fn().mockRejectedValue(new Error('Moderator only')),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getContractSupabase: jest.fn(async () => ({ id: 'm', createdTime: 1000 })),
  revalidateContractStaticProps: jest.fn(),
}))
jest.mock('shared/websockets/helpers', () => ({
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
  expect(broadcastNewChartAnnotation).toHaveBeenCalledWith('m', annotation)
  expect(revalidateContractStaticProps).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'm' })
  )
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
  expect(broadcastNewChartAnnotation).not.toHaveBeenCalled()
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
  expect(broadcastNewChartAnnotation).not.toHaveBeenCalled()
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
  await expect(remove(req, { uid: 'other' })).rejects.toThrow('Moderator only')
  await remove(req, author)
  expect((await db.query('select id from chart_annotations')).rows).toEqual([
    { id: 2 },
  ])
  expect(revalidateContractStaticProps).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'm' })
  )
  await expect(remove(req, author)).rejects.toMatchObject({ code: 404 })
})
