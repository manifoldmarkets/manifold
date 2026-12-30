import { parseTVStreamUrl } from './tv'

const ID = 'aB3_-xYz901'

describe('parseTVStreamUrl', () => {
  it.each([
    `https://www.youtube.com/watch?v=${ID}`,
    `https://www.youtube.com/watch?app=desktop&v=${ID}&t=30s`,
    `https://www.youtube.com/watch?v=${ID}#t=30`,
    `https://youtu.be/${ID}?si=abc`,
    `https://www.youtube.com/live/${ID}?si=abc`,
    `https://youtube.com/shorts/${ID}`,
    `https://www.youtube.com/embed/${ID}`,
    `m.youtube.com/watch?v=${ID}`,
  ])('reads the video from %s', (url) => {
    expect(parseTVStreamUrl(url)).toEqual({ source: 'youtube', streamId: ID })
  })

  it('reads Twitch channels and posts on X', () => {
    expect(parseTVStreamUrl('https://www.twitch.tv/some_channel')).toEqual({
      source: 'twitch',
      streamId: 'some_channel',
    })
    for (const site of ['x.com', 'twitter.com'])
      expect(
        parseTVStreamUrl(`https://${site}/someone/status/123456?s=20`)
      ).toEqual({ source: 'twitter', streamId: '123456' })
  })

  it('reads nothing from other text', () => {
    for (const text of [
      '',
      ID,
      'https://www.youtube.com/',
      'https://www.youtube.com/watch?v=short',
      `https://www.youtube.com/watch?v=${ID}toolong`,
      'https://www.youtube.com/@channel/live',
      'https://netflix.com/someone/status/123',
    ])
      expect(parseTVStreamUrl(text)).toBeUndefined()
  })
})
