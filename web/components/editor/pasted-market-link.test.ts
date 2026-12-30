// Which pasted links to a market become the market's name.
//
// Run: `yarn test:editor` at the repo root or in web/.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import type { Editor } from '@tiptap/react'
import * as apiModule from 'web/lib/api/api'
import { insertLinkPreviews } from 'web/components/editor/link-preview-node-view'

test('a link to one comment stays a link', async (t) => {
  t.after(() => mock.restoreAll())
  const market = 'https://manifold.markets/ann/will-it'
  // The market is looked up only to put its name in place of the link. Any
  // other link is asked for its preview. Nothing comes back here, so the
  // editor isn't touched.
  const asked = async (link: string) => {
    const paths: string[] = []
    mock.method(apiModule, 'api', async (path: string) => {
      paths.push(path)
    })
    await insertLinkPreviews({} as Editor, [link], 'test')
    return paths
  }
  assert.deepEqual(await asked(market), ['slug/:slug'])
  assert.deepEqual(await asked(`${market}?tab=trades`), ['slug/:slug'])
  assert.deepEqual(await asked(`${market}#c0mment`), ['fetch-link-preview'])
  assert.deepEqual(await asked(`${market}?play=true#c0mment`), [
    'fetch-link-preview',
  ])
})
