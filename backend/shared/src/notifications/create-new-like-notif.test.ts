import { PGlite } from '@electric-sql/pglite'
import { PostComment } from 'common/comment'
import { Reaction } from 'common/reaction'
import { TopLevelPost } from 'common/top-level-post'
import { PrivateUser, User } from 'common/user'
import { getDefaultNotificationPreferences } from 'common/user-notification-preferences'
import * as init from 'shared/supabase/init'
import { getPost } from 'shared/supabase/posts'
import { getPrivateUser, getUser } from 'shared/utils'
import { createLikeNotification } from './create-new-like-notif'

jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  getPrivateUser: jest.fn(),
  getUser: jest.fn(),
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('shared/supabase/posts', () => ({ getPost: jest.fn() }))
jest.mock('shared/websockets/server', () => ({ broadcast: jest.fn() }))
jest.setTimeout(60_000)

const db = new PGlite()
afterAll(() => db.close())

it.each(['post', 'comment'] as const)(
  'stores a like on a %s with an emoji across character 200',
  async (liked) => {
    const content = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'a'.repeat(199) + '🎄 and more' }],
        },
      ],
    }
    await db.exec(`
      create table if not exists user_notifications (user_id text,
        notification_id text, data jsonb, primary key (user_id, notification_id));
      create table if not exists old_post_comments (comment_id text, data jsonb);`)
    await db.query('insert into old_post_comments values ($1, $2)', [
      liked,
      { id: liked, postId: 'post', content } as Partial<PostComment>,
    ])
    jest.spyOn(init, 'createSupabaseDirectClient').mockReturnValue({
      oneOrNone: async (
        sql: string,
        args: unknown[],
        convert = (r: unknown) => r
      ) => (await db.query(init.pgp.as.format(sql, args))).rows.map(convert)[0],
    } as unknown as ReturnType<typeof init.createSupabaseDirectClient>)
    jest.mocked(getUser).mockResolvedValue({ id: 'fan', name: 'Fan' } as User)
    jest.mocked(getPrivateUser).mockResolvedValue({
      id: 'author',
      notificationPreferences: getDefaultNotificationPreferences(),
    } as PrivateUser)
    jest
      .mocked(getPost)
      .mockResolvedValue({ id: 'post', slug: 'post', content } as TopLevelPost)

    await createLikeNotification(
      {
        reaction_id: 'like',
        content_owner_id: 'author',
        user_id: 'fan',
        content_id: liked,
        content_type: liked,
      } as Reaction,
      liked === 'comment' ? 'post' : undefined
    )

    const { rows } = await db.query(
      `select data->>'sourceText' as text from user_notifications
       where notification_id = 'fan-${liked}-like'`
    )
    expect(rows).toEqual([{ text: 'a'.repeat(199) + '🎄' }])
  }
)
