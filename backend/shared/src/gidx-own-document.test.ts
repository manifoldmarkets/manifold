import { getOwnDocumentPath } from 'api/gidx/own-document'

const root = 'https://firebasestorage.googleapis.com/v0/b/our-private/o/'
const mine = 'private-images%2Fme%2Fid-document-passport.png'
const end = '?alt=media&token=a-token'
const path = (url: string) => getOwnDocumentPath(url, 'our-private', 'me')

test('finds a document this person uploaded', () => {
  expect(path(root + mine + end)).toBe(
    'private-images/me/id-document-passport.png'
  )
  expect(path(`${root}private-images%2Fme%2Fmy%20card%20%281%29.jpg`)).toBe(
    'private-images/me/my card (1).jpg'
  )
})

test.each([
  ['another site', `https://evil.example/o/${mine}`],
  [
    'a site named like ours',
    root.replace('.com', '.com.evil.example') + mine + end,
  ],
  [
    'our name before an @',
    root.replace('.com', '.com@evil.example') + mine + end,
  ],
  ['another port', root.replace('.com', '.com:8443') + mine + end],
  ['no encryption', root.replace('https', 'http') + mine + end],
  ['our own network', 'http://169.254.169.254/o/' + mine],
  ['another bucket', root.replace('our-private', 'theirs') + mine + end],
  ["someone else's file", root + mine.replace('me', 'someone') + end],
  ['a name that starts the same', root + mine.replace('me', 'me2') + end],
  ['another folder', `${root}user-images%2Fme%2Fphoto.png`],
  [
    'a way up to another file',
    `${root}${mine}/../${mine.replace('me', 'you')}`,
  ],
  ['more after the file', `${root}${mine}/more`],
  ['broken encoding', `${root}private-images%2Fme%2F%E0%A4%A`],
  ['something else', 'not an address'],
])('refuses %s', (_kind, url) => {
  expect(path(url)).toBeUndefined()
})
