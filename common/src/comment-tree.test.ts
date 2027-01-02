import { buildReplyTree, countReplies, ReplyNode } from './comment-tree'

type Reply = { id: string; parentReplyId?: string; deleted?: boolean }

const shape = (nodes: ReplyNode<Reply>[]): unknown[] =>
  nodes.map((n) =>
    n.children.length ? [n.comment.id, shape(n.children)] : n.comment.id
  )

describe('buildReplyTree', () => {
  it('lists replies with no parent reply at the top, in order', () => {
    expect(shape(buildReplyTree([{ id: 'a' }, { id: 'b' }]))).toEqual([
      'a',
      'b',
    ])
  })

  it('nests replies to replies, even if listed before their parent', () => {
    const tree = buildReplyTree([
      { id: 'c', parentReplyId: 'b' },
      { id: 'a' },
      { id: 'b', parentReplyId: 'a' },
      { id: 'd', parentReplyId: 'a' },
    ])
    expect(shape(tree)).toEqual([['a', [['b', ['c']], 'd']]])
    expect(countReplies(tree[0])).toBe(3)
  })

  it('lists replies past the depth limit at the limit', () => {
    const chain = [
      { id: 'a' },
      { id: 'b', parentReplyId: 'a' },
      { id: 'c', parentReplyId: 'b' },
      { id: 'd', parentReplyId: 'c' },
    ]
    expect(shape(buildReplyTree(chain, 2))).toEqual([['a', ['b', 'c', 'd']]])
    expect(shape(buildReplyTree(chain, 1))).toEqual(['a', 'b', 'c', 'd'])
  })

  it('moves replies to a deleted reply up past it', () => {
    const tree = buildReplyTree([
      { id: 'a' },
      { id: 'b', parentReplyId: 'a', deleted: true },
      { id: 'c', parentReplyId: 'b' },
    ])
    expect(shape(tree)).toEqual([['a', ['c']]])
  })

  it('keeps a reply whose parent is missing or circular', () => {
    const tree = buildReplyTree([
      { id: 'a', parentReplyId: 'gone' },
      { id: 'b', parentReplyId: 'c' },
      { id: 'c', parentReplyId: 'b' },
    ])
    expect(shape(tree)).toEqual(['a', 'b', 'c'])
  })
})
