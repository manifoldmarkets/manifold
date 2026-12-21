import Mention from '@tiptap/extension-mention'
import * as tiptap from '@tiptap/react'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as device from 'web/lib/util/device'
import { nodeViewMiddleware } from './nodeview-middleware'
import { UserMention } from './user-mention/user-mention'
import { generateReact, getField } from './utils'

test('only the Android editor separates a mention from keyboard composition', (t) => {
  // Render the component Tiptap mounts inside the non-editable mention.
  t.mock.method(
    tiptap,
    'ReactNodeViewRenderer',
    (component: unknown) => component
  )
  const android = t.mock.method(device, 'isAndroid', () => true)
  const mention = Mention.extend({
    renderReact: ({ label }: { label: string }) => (
      <UserMention userName={label} />
    ),
  })
  const [extension] = nodeViewMiddleware([mention])
  const node = { type: 'mention', attrs: { id: 'test', label: 'Gen' } }
  const NodeView: ComponentType<{ node: typeof node }> = getField(
    extension,
    'addNodeView'
  )()
  const render = () => renderToStaticMarkup(<NodeView node={node} />)

  const published = renderToStaticMarkup(<>{generateReact(node, [mention])}</>)
  assert.match(published, /@Gen/)
  assert.doesNotMatch(published, /\u200b/)
  assert.ok(render().includes(published + '\u200b'))

  android.mock.mockImplementation(() => false)
  assert.doesNotMatch(render(), /\u200b/)
})
