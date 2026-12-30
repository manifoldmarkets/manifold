import { withEmailCampaign } from './email-campaign'

it('names a plain link', () => {
  expect(
    withEmailCampaign('https://manifold.markets/jo/will-it-rain', 'e', 'v1')
  ).toBe('https://manifold.markets/jo/will-it-rain?c=e&cr=v1')
})

it('keeps the rest of the link and replaces older names', () => {
  expect(
    withEmailCampaign('https://manifold.markets/a/b?play=true&c=x#c1', 'e', 'v')
  ).toBe('https://manifold.markets/a/b?play=true&c=e&cr=v#c1')
})
