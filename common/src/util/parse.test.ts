import { richTextToString } from './parse'

describe('richTextToString', () => {
  const embedText = (attrs?: { src: string }) =>
    richTextToString({ type: 'doc', content: [{ type: 'iframe', attrs }] })

  it('labels an embed and gives its address', () => {
    expect(embedText({ src: 'https://example.com/video' })).toBe(
      '[embed](https://example.com/video)'
    )
  })

  it('labels an embed that has no address', () => {
    expect(embedText()).toBe('[embed]')
  })
})
