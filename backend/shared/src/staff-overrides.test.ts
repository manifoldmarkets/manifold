// The legacy routes use authEndpoint, outside the typed route gate. Exercise
// them with the same account signed in and with a fresh house key.
jest.mock('firebase-admin', () => ({
  auth: () => ({ verifyIdToken: async (uid: string) => ({ user_id: uid }) }),
}))
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual('common/envs/constants'),
  isAdminId: (uid: string) => uid === 'house',
  isHouseApiKeyAccountId: (uid: string) => uid === 'house',
}))
jest.mock('./utils', () => ({
  getUnbannedPrivateUserByKey: async (id: string) => ({ id }),
  isApiKeyFresh: async () => true,
  getUser: async (id: string) => ({ id }),
  getContract: jest.fn(),
  getContractSupabase: jest.fn(),
  log: Object.assign(jest.fn(), { info: jest.fn(), warn: jest.fn() }),
  revalidateContractStaticProps: jest.fn(),
  revalidateStaticProps: jest.fn(),
  sanitizeJsonContent: (content: unknown) => content,
}))
jest.mock('./supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  createSupabaseClient: jest.fn(),
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('./supabase/utils', () => ({
  update: jest.fn(),
  insert: jest.fn(async () => ({ id: 'g', name: 'topic' })),
  bulkInsert: jest.fn(),
  updateData: jest.fn(async () => ({ id: 'post', data: {} })),
}))
jest.mock('./supabase/contracts', () => ({
  updateContract: jest.fn(),
  getContractIdFromSlug: async () => 'market',
}))
jest.mock('./supabase/dashboard', () => ({ updateDashboardGroups: jest.fn() }))
jest.mock('./supabase/posts', () => ({ getPost: jest.fn() }))
jest.mock('./supabase/answers', () => ({
  getAnswer: jest.fn(),
  updateAnswer: jest.fn(),
}))
jest.mock('./record-contract-edit', () => ({ recordContractEdit: jest.fn() }))
jest.mock('./supabase/contract-comments', () => ({}))
jest.mock('./analytics', () => ({ track: jest.fn() }))
jest.mock('./websockets/helpers', () => ({
  broadcastChartAnnotationChange: jest.fn(),
  broadcastNewChartAnnotation: jest.fn(),
  broadcastTVScheduleUpdate: jest.fn(),
}))
jest.mock('./helpers/fn-queue', () => ({
  betsQueue: { enqueueFn: (run: () => unknown) => run() },
}))
jest.mock('./helpers/embeddings', () => ({}))
jest.mock('./update-group-contracts-internal', () => ({
  addGroupToContract: jest.fn(),
  canUserAddGroupToMarket: () => true,
}))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, run: unknown) => run,
  getActiveUserBans: async () => [],
  throwIfBannedFromAction: async () => undefined,
}))
jest.mock('api/create-post-comment', () => ({ revalidatePost: jest.fn() }))
jest.mock('./oracle-feeds', () => ({}))
jest.mock('./create-notification', () => ({}))
jest.mock('./txn/run-txn', () => ({}))
jest.mock('./supabase/users', () => ({}))
jest.mock('./perps/creator-accounts', () => ({ getMnxCreatorId: () => 'mnx' }))

import type { Request, Response } from 'express'
import { API } from 'common/api/schema'
import type { AuthedUser } from 'api/helpers/endpoint'
import { createchartannotation } from 'api/create-chart-annotation'
import { deletechartannotation } from 'api/delete-chart-annotation'
import { editChartAnnotation } from 'api/edit-chart-annotation'
import { deleteMarket } from 'api/delete-market'
import { creategroup } from 'api/create-group'
import { updategroup } from 'api/update-group'
import { updategroupprivacy } from 'api/update-group-privacy'
import { updatememberrole } from 'api/update-group-member-role'
import { deleteGroup } from 'api/delete-group'
import { editanswercpmm } from 'api/edit-answer'
import { addOrRemoveTopicFromContract } from 'api/add-topic-to-market'
import { updatedashboard } from 'api/update-dashboard'
import { deletedashboard } from 'api/delete-dashboard'
import { settv, deletetv } from 'api/set-tv'
import { updatePost } from 'api/update-post'
import { editPostComment } from 'api/edit-post-comment'
import { getPerpSuggestions } from 'api/perp-suggestions'
import { checkManagramPermissions } from 'api/managram'
import { getMnxDashboard } from 'api/get-mnx-dashboard'
import { searchMyGroups } from 'api/search-groups'
import {
  createSupabaseClient,
  createSupabaseDirectClient,
} from './supabase/init'
import { insert, update, updateData } from './supabase/utils'
import { getContract, getContractSupabase } from './utils'
import { updateContract } from './supabase/contracts'
import { getPost } from './supabase/posts'
import { getAnswer, updateAnswer } from './supabase/answers'
import { addGroupToContract } from './update-group-contracts-internal'

const key = { uid: 'house', creds: { kind: 'key', data: 'house' } } as const
const session = { uid: 'house', creds: { kind: 'jwt' } } as AuthedUser
const owner = { ...key, uid: 'user' }
const req = {} as Request
const pg = {
  one: jest.fn(),
  oneOrNone: jest.fn(),
  none: jest.fn(),
  map: jest.fn(),
  manyOrNone: jest.fn(),
  tx: (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(pg),
}
const note = {
  creator_id: 'user',
  contract_id: 'market',
  contract_creator_id: 'user',
}
// One row that every read gets: a topic member and a chart note.
const group = {
  id: 'g',
  privacy_status: 'public',
  member_id: 'other',
  ...note,
}
const market = { id: 'market', creatorId: 'user', resolution: 'CANCEL' }
const forbidden = { code: 403 }

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(createSupabaseDirectClient).mockReturnValue(pg as never)
  jest.mocked(getContract).mockResolvedValue(market as never)
  jest.mocked(getContractSupabase).mockResolvedValue(market as never)
  jest
    .mocked(getPost)
    .mockResolvedValue({ id: 'post', creatorId: 'user' } as never)
  pg.oneOrNone.mockReset().mockResolvedValue(group)
  pg.one.mockReset().mockResolvedValue({
    id: 1,
    creator_id: 'user',
    contract_creator_id: 'user',
    count: 0,
  })
  pg.manyOrNone.mockResolvedValue([])
  pg.map.mockResolvedValue([])
})

const call = async (
  handler: typeof updategroup,
  body: object,
  auth = 'Key house'
) => {
  const next = jest.fn()
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  await handler(
    { body, get: () => auth } as unknown as Request,
    res as unknown as Response,
    next
  )
  if (next.mock.calls.length) throw next.mock.calls[0][0]
  expect(res.json).toHaveBeenCalled()
}

it.each([
  ['updategroup', updategroup, { id: 'g', about: 'topic' }],
  [
    'updategroupprivacy',
    updategroupprivacy,
    { groupId: 'g', privacy: 'curated' },
  ],
  [
    'updatememberrole',
    updatememberrole,
    { groupId: 'g', memberId: 'other', role: 'admin' },
  ],
  [
    'create-chart-annotation',
    createchartannotation,
    { contractId: 'market', text: 'event', eventTime: 1 },
  ],
  ['delete-chart-annotation', deletechartannotation, { id: 1 }],
] as const)(
  '%s requires a session for a site override',
  async (_, handler, body) => {
    await expect(call(handler, body)).rejects.toMatchObject(forbidden)
    expect(pg.none).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(pg.one.mock.calls.some(([sql]) => /insert|update/i.test(sql))).toBe(
      false
    )
    await call(handler, body, 'Bearer house')
    pg.oneOrNone.mockResolvedValue({ ...group, role: 'admin' })
    await call(handler, body, 'Key user')
  }
)

it('reserves official topics for signed-in admins', async () => {
  pg.oneOrNone.mockResolvedValue(null)
  const body = {
    name: 'MS Official NBA',
    memberIds: [],
    privacyStatus: 'public',
  }
  await expect(call(creategroup, body)).rejects.toMatchObject(forbidden)
  expect(insert).not.toHaveBeenCalled()
  await call(creategroup, body, 'Bearer house')
  await call(creategroup, { ...body, name: 'Sports' }, 'Key user')
})

it.each([
  ['updategroup', updategroup, { id: 'g', about: 'topic' }],
  [
    'updategroupprivacy',
    updategroupprivacy,
    { groupId: 'g', privacy: 'curated' },
  ],
  [
    'updatememberrole',
    updatememberrole,
    { groupId: 'g', memberId: 'other', role: 'admin' },
  ],
] as const)(
  '%s takes a session on an official sports topic, for the admin who runs it too',
  async (_, handler, body) => {
    pg.oneOrNone.mockResolvedValue({
      ...group,
      slug: 'ms-official-nba',
      role: 'admin',
    })
    await expect(call(handler, body)).rejects.toMatchObject({
      code: 403,
      message: expect.stringMatching(/^Sign in on the website/),
    })
    expect(pg.none).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(pg.one).not.toHaveBeenCalled()
    await call(handler, body, 'Bearer house')
    // An ordinary account that runs the topic keeps its key access.
    await call(handler, body, 'Key user')
    // Another topic with a similar name is not official.
    pg.oneOrNone.mockResolvedValue({
      ...group,
      slug: 'ms-officially-fun',
      role: 'admin',
    })
    await call(handler, body)
  }
)

it('takes a session to delete an official sports topic', async () => {
  const remove = (auth: AuthedUser) => deleteGroup({ id: 'g' }, auth)
  pg.oneOrNone.mockResolvedValue({
    ...group,
    slug: 'ms-official',
    role: 'admin',
  })
  await expect(remove(key)).rejects.toMatchObject({
    code: 403,
    message: expect.stringMatching(/^Sign in on the website/),
  })
  expect(pg.none).not.toHaveBeenCalled()
  await remove(session)
  // An ordinary account that runs the topic keeps its key access.
  await remove(owner)
  expect(pg.none).toHaveBeenCalledTimes(4)
})

it("takes a session to delete a mod's note on someone else's chart, for the mod too", async () => {
  pg.oneOrNone.mockResolvedValue({ ...note, creator_id: 'house' })
  await expect(call(deletechartannotation, { id: 1 })).rejects.toMatchObject(
    forbidden
  )
  expect(pg.none).not.toHaveBeenCalled()
  await call(deletechartannotation, { id: 1 }, 'Bearer house')
  expect(pg.none).toHaveBeenCalledTimes(1)
  // A staff key still deletes a note on its owner's own market.
  pg.oneOrNone.mockResolvedValue({
    ...note,
    creator_id: 'house',
    contract_creator_id: 'house',
  })
  await call(deletechartannotation, { id: 1 })
  expect(pg.none).toHaveBeenCalledTimes(2)
  // An ordinary author's key still deletes its note when the market row is
  // gone.
  pg.oneOrNone.mockResolvedValue({ ...note, contract_creator_id: null })
  await call(deletechartannotation, { id: 1 }, 'Key user')
  expect(pg.none).toHaveBeenCalledTimes(3)
})

it("takes a session to edit a mod's own note on someone else's chart", async () => {
  const body = { id: 1, eventTime: 1, text: 'Moved', probChange: null }
  pg.oneOrNone.mockResolvedValue({ ...note, creator_id: 'house' })
  await expect(call(editChartAnnotation, body)).rejects.toMatchObject(forbidden)
  // Only the note was read.
  expect(pg.oneOrNone).toHaveBeenCalledTimes(1)
  await call(editChartAnnotation, body, 'Bearer house')
  expect(pg.oneOrNone.mock.calls[2][0]).toMatch(/update chart_annotations/)
  // An ordinary owner's key still edits a note on its own market.
  pg.oneOrNone.mockResolvedValue(note)
  await call(editChartAnnotation, body, 'Key user')
})

it('takes a session to rename an answer that a staff override added', async () => {
  const body = { contractId: 'market', answerId: 'a', text: 'Renamed' }
  const multi = { ...market, mechanism: 'cpmm-multi-2', resolution: undefined }
  const answerBy = (userId: string) =>
    jest.mocked(getAnswer).mockResolvedValue({
      id: 'a',
      contractId: 'market',
      userId,
      createdTime: Date.now(),
    } as never)
  const onlyCreator = { ...multi, addAnswersMode: 'ONLY_CREATOR' }

  // An admin's answer on someone else's creator-only market.
  jest.mocked(getContract).mockResolvedValue(onlyCreator as never)
  answerBy('house')
  await expect(call(editanswercpmm, body)).rejects.toMatchObject({
    code: 403,
    message: expect.stringMatching(/^Sign in on the website/),
  })
  expect(updateAnswer).not.toHaveBeenCalled()
  await call(editanswercpmm, body, 'Bearer house')
  expect(updateAnswer).toHaveBeenCalledTimes(1)

  // Where anyone may add answers, the same key renames its own answer, and
  // so it does on its owner's own market.
  jest
    .mocked(getContract)
    .mockResolvedValue({ ...multi, addAnswersMode: 'ANYONE' } as never)
  await call(editanswercpmm, body)
  jest
    .mocked(getContract)
    .mockResolvedValue({ ...onlyCreator, creatorId: 'house' } as never)
  await call(editanswercpmm, body)
  expect(updateAnswer).toHaveBeenCalledTimes(3)

  // An ordinary account's key is not affected: its answer went in while
  // anyone could add one, and the creator has since closed that.
  jest.mocked(getContract).mockResolvedValue(onlyCreator as never)
  answerBy('someone')
  await call(editanswercpmm, body, 'Key someone')
  expect(updateAnswer).toHaveBeenCalledTimes(4)
})

it('allows group deletion by local admins or signed-in moderators', async () => {
  const remove = (auth: AuthedUser) => deleteGroup({ id: 'g' }, auth)
  await expect(remove(key)).rejects.toMatchObject(forbidden)
  expect(pg.none).not.toHaveBeenCalled()
  await remove(session)
  pg.oneOrNone.mockResolvedValue({ ...group, role: 'admin' })
  await remove(owner)
})

it('limits topic tags even on a house-owned market', async () => {
  const add = (auth: AuthedUser) =>
    addOrRemoveTopicFromContract(
      { contractId: 'market', groupId: 'g', remove: false },
      auth,
      req
    )
  jest
    .mocked(getContract)
    .mockResolvedValue({ ...market, creatorId: 'house' } as never)
  pg.one.mockResolvedValue({ count: 1000 })
  await expect(add(key)).rejects.toMatchObject(forbidden)
  expect(addGroupToContract).not.toHaveBeenCalled()
  await add(session)
  // The market's creator, below the cap.
  jest.mocked(getContract).mockResolvedValue(market as never)
  pg.one.mockResolvedValue({ count: 0 })
  await add(owner)
})

it('does not delete a sibling cash market with the creator key', async () => {
  const body = { contractId: 'market' }
  jest.mocked(getContract).mockResolvedValue({
    ...market,
    creatorId: 'house',
    siblingContractId: 'cash',
  } as never)
  await expect(call(deleteMarket, body)).rejects.toMatchObject(forbidden)
  expect(updateContract).not.toHaveBeenCalled()
  await call(deleteMarket, body, 'Bearer house')
  jest.mocked(getContract).mockResolvedValue(market as never)
  await call(deleteMarket, body, 'Key user')
})

it('requires a session to delete a dashboard', async () => {
  const body = { dashboardId: 'd' }
  const eq = jest.fn(async () => ({}))
  jest.mocked(createSupabaseClient).mockReturnValue({
    from: () => ({ update: () => ({ eq }) }),
  } as never)
  await expect(call(deletedashboard, body)).rejects.toMatchObject(forbidden)
  expect(createSupabaseClient).not.toHaveBeenCalled()
  await call(deletedashboard, body, 'Bearer house')
  expect(eq).toHaveBeenCalledTimes(1)
})

it('scopes dashboard writes by creator unless staff signed in', async () => {
  const body = { title: 'Title', dashboardId: 'd', topics: [], items: [] }
  for (const auth of ['Key house', 'Key user', 'Bearer house']) {
    await call(updatedashboard, body, auth)
    const sql = pg.oneOrNone.mock.calls.pop()?.[0] as string
    expect(sql.includes('and creator_id = $4')).toBe(auth.startsWith('Key'))
  }
})

const tvEvent = {
  id: '1',
  slug: 'event',
  title: 'Title',
  streamId: 's',
  source: 'twitch',
  startTime: '1',
  endTime: '2',
  isFeatured: false,
}

it('refuses to feature a TV event with a house key', async () => {
  pg.one.mockResolvedValue({ written: true, existed: true })
  await expect(
    call(settv, { ...tvEvent, isFeatured: true })
  ).rejects.toMatchObject(forbidden)
  expect(pg.one).not.toHaveBeenCalled()
})

it('scopes TV edits and deletion by creator unless staff signed in', async () => {
  pg.one.mockResolvedValue({ written: true, existed: true })
  for (const auth of ['Key house', 'Key user', 'Bearer house']) {
    const moderator = auth === 'Bearer house'
    await call(settv, { ...tvEvent, isFeatured: moderator }, auth)
    expect(pg.one.mock.calls.pop()?.[1].slice(6, 9)).toEqual([
      moderator,
      '1',
      moderator,
    ])
    await call(deletetv, { id: '1' }, auth)
    expect(pg.one.mock.calls.pop()?.[1][1]).toBe(moderator)
  }
})

it.each([false, true])(
  'requires a session for post overrides (relisting: %s)',
  async (relist) => {
    const save = (auth: AuthedUser) =>
      updatePost(
        API['update-post'].props.parse({ id: 'post', visibility: 'public' }),
        auth,
        req
      )
    if (relist)
      jest.mocked(getPost).mockResolvedValue({
        id: 'post',
        creatorId: 'house',
        visibility: 'unlisted',
        unlistedById: 'mod',
      } as never)
    await expect(save(key)).rejects.toMatchObject(forbidden)
    expect(updateData).not.toHaveBeenCalled()
    await save(session)
    if (!relist) await save(owner)
  }
)

const savePost = (props: object, auth: AuthedUser) =>
  updatePost(
    API['update-post'].props.parse({ id: 'post', ...props }),
    auth,
    req
  )
const savedPosts = () =>
  jest.mocked(updateData).mock.calls.map(([, , , data]) => data)

it.each(['isAnnouncement', 'isChangeLog'] as const)(
  'requires a session to edit a post with %s, for its author too',
  async (flag) => {
    jest.mocked(getPost).mockResolvedValue({
      id: 'post',
      creatorId: 'house',
      [flag]: true,
    } as never)
    for (const props of [{ title: 'New title' }, { visibility: 'unlisted' }])
      await expect(savePost(props, key)).rejects.toMatchObject(forbidden)
    expect(updateData).not.toHaveBeenCalled()
    await savePost({ title: 'New title' }, session)
    expect(savedPosts()).toEqual([{ id: 'post', title: 'New title' }])
  }
)

it("lets a staff key edit its owner's ordinary post", async () => {
  jest
    .mocked(getPost)
    .mockResolvedValue({ id: 'post', creatorId: 'house' } as never)
  await savePost({ title: 'New title' }, key)
  expect(savedPosts()).toEqual([{ id: 'post', title: 'New title' }])
})

it("keeps a mod's unlisting when the author edits the post or unlists it again", async () => {
  jest.mocked(getPost).mockResolvedValue({
    id: 'post',
    creatorId: 'user',
    visibility: 'unlisted',
    unlistedById: 'mod',
  } as never)
  await savePost({ title: 'New title' }, owner)
  await savePost({ visibility: 'unlisted' }, owner)
  expect(savedPosts()).toEqual([
    { id: 'post', title: 'New title' },
    { id: 'post', visibility: 'unlisted' },
  ])
  await expect(savePost({ visibility: 'public' }, owner)).rejects.toMatchObject(
    forbidden
  )
  expect(updateData).toHaveBeenCalledTimes(2)
})

it('records who unlists a post', async () => {
  jest.mocked(getPost).mockResolvedValue({
    id: 'post',
    creatorId: 'user',
    visibility: 'public',
  } as never)
  await savePost({ visibility: 'unlisted' }, owner)
  // A mod unlists a post its author had unlisted, so the author can't relist.
  jest.mocked(getPost).mockResolvedValue({
    id: 'post',
    creatorId: 'user',
    visibility: 'unlisted',
    unlistedById: 'user',
  } as never)
  await savePost({ visibility: 'unlisted' }, session)
  expect(savedPosts()).toEqual([
    { id: 'post', visibility: 'unlisted', unlistedById: 'user' },
    { id: 'post', visibility: 'unlisted', unlistedById: 'house' },
  ])
})

it('allows author edits but requires a session for moderator edits', async () => {
  pg.oneOrNone.mockResolvedValue({ userId: 'user', id: 'c' })
  const edit = (auth: AuthedUser) =>
    editPostComment(
      API['edit-post-comment'].props.parse({
        postId: 'post',
        commentId: 'c',
        content: { type: 'doc', content: [] },
      }),
      auth,
      req
    )
  await expect(edit(key)).rejects.toMatchObject(forbidden)
  expect(updateData).not.toHaveBeenCalled()
  await edit(session)
  await edit(owner)
})

it('only shows hidden suggestions to moderators with a session', async () => {
  for (const auth of [key, owner, session]) {
    await getPerpSuggestions(
      API['get-perp-suggestions'].props.parse({ includeHidden: 'true' }),
      auth,
      req
    )
    expect(pg.map.mock.calls.pop()?.[0].includes('where not s.hidden')).toBe(
      auth !== session
    )
  }
})

it('only bypasses the membership filter for signed-in admins', async () => {
  for (const auth of [key, owner, session]) {
    await searchMyGroups(
      API['search-my-groups'].props.parse({
        term: '',
        offset: 0,
        limit: 5,
        type: 'lite',
      }),
      auth,
      req
    )
    expect(pg.map.mock.calls.pop()?.[0].includes('is_admin(')).toBe(
      auth === session
    )
  }
})

it.each([
  [10, 'M$', true],
  [9, 'M$', false],
  [-10, 'M$', false],
  [10, 'CASH', false],
] as const)(
  'requires a session for privileged managrams (%s %s, paused: %s)',
  (amount, token, paused) => {
    expect(() => checkManagramPermissions(key, amount, token, paused)).toThrow(
      /Sign in/
    )
    expect(() =>
      checkManagramPermissions(owner, amount, token, paused)
    ).toThrow()
    checkManagramPermissions(session, amount, token, paused)
    checkManagramPermissions(owner, 10, 'M$', false)
  }
)

it('requires a session for admin access to the MNX account', async () => {
  pg.oneOrNone.mockResolvedValue({ id: 'mnx', data: {} })
  await expect(getMnxDashboard({}, key, req)).rejects.toMatchObject(forbidden)
  expect(pg.oneOrNone).not.toHaveBeenCalled()
  await getMnxDashboard({}, session, req)
  await getMnxDashboard({}, { ...key, uid: 'mnx' }, req)
})
