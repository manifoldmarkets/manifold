import { getCommentThread } from './contract-comments'
import { SupabaseDirectClient } from './init'

const said = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})
const rows: Record<string, object> = {
  parent: { id: 'parent', content: said('parent words'), createdTime: 1 },
  gone: {
    id: 'gone',
    content: said('gone words'),
    text: 'gone words',
    createdTime: 2,
    deleted: true,
  },
  reply: {
    id: 'reply',
    content: said('reply words'),
    createdTime: 3,
    replyToCommentId: 'gone',
  },
}
const pg = {
  oneOrNone: async (_sql: string, [id]: string[], convert: (r: any) => any) =>
    convert(rows[id] ? { data: rows[id], likes: 0 } : null),
  multi: async () => [[{ data: rows.reply, likes: 0 }], [], []],
} as unknown as SupabaseDirectClient

describe('getCommentThread', () => {
  it('keeps the text of a comment', async () => {
    const { parentComment } = await getCommentThread(pg, 'parent', 'c1')
    expect(JSON.stringify(parentComment)).toContain('parent words')
  })

  it.each(['gone', 'reply'])(
    'leaves out the text of a deleted comment, asked for %s',
    async (id) => {
      const thread = await getCommentThread(pg, id, 'c1')
      expect(thread.parentComment).toMatchObject({ id: 'gone', deleted: true })
      expect(JSON.stringify(thread)).not.toContain('gone words')
      expect(JSON.stringify(thread.replyComments)).toContain('reply words')
    }
  )

  it('answers with nothing for an unknown comment', async () => {
    const thread = await getCommentThread(pg, 'nope', 'c1')
    expect(thread.parentComment).toBeNull()
  })
})
