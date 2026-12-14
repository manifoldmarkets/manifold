import {
  jobAlertEmail,
  plainJobAlertMessage,
  plainJobAlertText,
  toggleJobAlertBold,
} from './job-alerts'

describe('job alert formatting', () => {
  const params = {
    firstName: 'Alex',
    body: 'Explore **remote roles**\nwith **Upstart & Manifold**.',
    url: 'https://manifold.markets/jobs',
    unsubscribeUrl: 'https://api.manifold.markets/unsubscribe?id=alex&sig=test',
    preferencesUrl: 'https://manifold.markets/jobs#job-interest',
  }

  it('renders emphasis and line breaks while keeping push and text email readable', () => {
    const { html, text } = jobAlertEmail(params)
    const plain = 'Explore remote roles\nwith Upstart & Manifold.'
    expect(plainJobAlertText(params.body)).toBe(plain)
    expect(text).toContain(plain)
    expect(html).toContain(
      'Explore <strong>remote roles</strong><br>with <strong>Upstart &amp; Manifold</strong>.'
    )
    expect(plainJobAlertText('cost ** estimate')).toBe('cost ** estimate')
  })

  it('toggles selected text, including selections crossing bold markers', () => {
    const marked = toggleJobAlertBold('New roles', 4, 9)
    expect(marked).toEqual({ value: 'New **roles**', start: 6, end: 11 })
    expect(
      toggleJobAlertBold(marked.value, marked.start, marked.end).value
    ).toBe('New roles')
    expect(toggleJobAlertBold(marked.value, 0, marked.value.length).value).toBe(
      '**New roles**'
    )
    expect(toggleJobAlertBold('**New roles**', 6, 11).value).toBe(
      '**New **roles'
    )
    expect(toggleJobAlertBold('New ', 4, 4)).toEqual({
      value: 'New **bold text**',
      start: 6,
      end: 15,
    })
  })

  it('links the two short footer labels to their original destinations', () => {
    const { html, text } = jobAlertEmail(params)
    expect(html).toContain(
      'href="https://api.manifold.markets/unsubscribe?id=alex&amp;sig=test">unsubscribe</a>'
    )
    expect(html).toContain(
      `href="${params.preferencesUrl}">update preferences</a>`
    )
    expect(html.replace(/<[^>]*>/g, '')).not.toContain('https://')
    expect(text).toContain(params.unsubscribeUrl)
    expect(text).toContain(params.preferencesUrl)
  })

  it('ignores emphasis in both bodies when identifying repeat sends', () => {
    const message = {
      title: 'New roles',
      body: 'Apply today.',
      path: '/jobs',
      emailSubject: 'New roles',
      emailBody: 'Explore open roles.',
    }
    expect(
      plainJobAlertMessage({
        ...message,
        body: '**Apply** today.',
        emailBody: 'Explore **open roles**.',
      })
    ).toEqual(message)
    expect(
      plainJobAlertMessage({ ...message, emailBody: 'Explore other roles.' })
    ).not.toEqual(message)
  })

  it('escapes the greeting and literal markup in the message', () => {
    const { html } = jobAlertEmail({
      ...params,
      firstName: 'A&B',
      body: '**<u>role</u>**',
    })
    expect(html).toContain('Hi A&amp;B,')
    expect(html).toContain('<strong>&lt;u&gt;role&lt;/u&gt;</strong>')
  })
})
