import { readdirSync } from 'fs'
import { join } from 'path'
import { RESERVED_PATHS } from './constants'

// A page wins over /[username], so nobody could open the profile, or the
// markets, of a user named after one.
it('no username can be taken that is also a page', () => {
  const pages = readdirSync(join(__dirname, '../../../web/pages'))
    .map((file) => file.split('.')[0])
    // Usernames are letters, digits and underscores (cleanUsername).
    .filter((name) => name !== 'index' && /^\w+$/.test(name))

  expect(pages).toContain('explore')
  expect(pages.filter((name) => !RESERVED_PATHS.includes(name))).toEqual([])
})
