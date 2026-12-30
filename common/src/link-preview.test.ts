import { fetchLinkPreview, onlyPreviewTags } from './link-preview'

const url = 'https://news.example/rain'
const preview = (data: string) =>
  fetchLinkPreview(url, async () => ({
    url,
    headers: { 'content-type': 'text/html' },
    data,
  }))

describe('the preview of a page someone else chose', () => {
  it('has the title, description, site and picture', async () => {
    expect(
      await preview(`<!doctype html><html><head>
        <TITLE lang="en">Rain in Oslo</TITLE>
        <meta property="og:description" content="It rained > 20 mm, 'again'">
        <meta property='og:site_name'
          content='The "News"'/>
        </head><body><div><p>Text</p><img src="/rain.png"></div></body></html>`)
    ).toEqual({
      url,
      title: 'Rain in Oslo',
      description: "It rained > 20 mm, 'again'",
      siteName: 'The "News"',
      image: 'https://news.example/rain.png',
    })
  })

  it('leaves out what only looks like a tag', () => {
    expect(
      onlyPreviewTags(
        `<script>'<img src="a.png">'</script><!-- <title>Old</title> -->` +
          `<style>/* <meta> */</style><metal><link rel="icon" href="b">`
      )
    ).toBe('<link rel="icon" href="b">')
  })

  it.each([
    ['noscript', '<noscript><img src="/no.png"></noscript>'],
    ['an iframe', '<iframe><img src="/no.png"></iframe>'],
    ['a textarea', '<textarea><img src="/no.png"></textarea>'],
    ['an empty icon title', '<svg><title/><path/></svg>'],
  ])('is not changed by %s', async (_kind, body) => {
    expect(
      await preview(`<title>Rain</title>${body}<img src="/rain.png">`)
    ).toEqual({ url, title: 'Rain', image: 'https://news.example/rain.png' })
  })

  it.each([
    ['tags nested very deeply', '<div>'.repeat(1_000_000)],
    ['many pictures', '<img src=a>'.repeat(400_000)],
    ['titles that never end', '<title>'.repeat(700_000)],
    ['quotes that never end', `<meta a="'`.repeat(500_000)],
    [
      'an unquoted value with a quote in it',
      `<meta a=x'>${'<div>'.repeat(50_000)}`,
    ],
    ['a stray quote', `<img src="a"">${'<div>'.repeat(50_000)}`],
    ['a custom element', `<title-x>${'<div>'.repeat(50_000)}</title-x>`],
    [
      'a long end tag',
      `<title></title ${'a'.repeat(101)}>${'<div>'.repeat(50_000)}</title>`,
    ],
    [
      'very many attributes',
      `<meta ${Array.from({ length: 200_000 }, (_, i) => `a${i}`).join(' ')}>`,
    ],
    [
      'many tags with many attributes',
      `<meta ${Array.from({ length: 1_600 }, (_, i) => `a${i}`).join(
        ' '
      )}>`.repeat(500),
    ],
    ['comments that never end', '<!--'.repeat(1_200_000)],
  ])('is quick for %s', async (_kind, body) => {
    const start = Date.now()
    await preview(`<title>Rain</title>${body}`)
    expect(Date.now() - start).toBeLessThan(4000)
  })
})
