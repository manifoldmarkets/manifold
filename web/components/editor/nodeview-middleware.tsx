import { Extensions } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react'
import clsx from 'clsx'
import { isAndroid } from 'web/lib/util/device'
import { getField, pickStoredAttrs } from './utils'

export const nodeViewMiddleware = (extensions: Extensions) => {
  return extensions.map((e) => {
    const renderReact = getField(e, 'renderReact')
    if (renderReact) {
      return e
        .extend({
          addNodeView: () =>
            ReactNodeViewRenderer((props: any) => (
              <NodeViewWrapper
                className={clsx(
                  e.name,
                  'contents',
                  props.selected && '[&>*]:outline-dotted'
                )}
              >
                {renderReact(
                  {
                    ...pickStoredAttrs(props.node.attrs),
                    deleteNode: props.deleteNode,
                  },
                  props.children
                )}
                {/* Android keyboards can recompose a name on Backspace and
                    append its shortened text. Keep the word break inside the
                    non-editable node so it never enters the document. */}
                {e.name === 'mention' && isAndroid() && '\u200b'}
              </NodeViewWrapper>
            )),
        })
        .configure(e.options)
    } else {
      return e
    }
  })
}
