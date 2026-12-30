import type { MentionOptions } from '@tiptap/extension-mention'
import { PluginKey } from 'prosemirror-state'
import { MentionList } from './contract-mention-list'
import { makeMentionRender } from '../user-mention/mention-suggestion'
import { searchContracts } from 'web/lib/api/api'

type Suggestion = MentionOptions['suggestion']

export const contractMentionSuggestion: Suggestion = {
  char: '%',
  allowSpaces: true,
  allowedPrefixes: [' '],
  // exit if space right after % symbol, or if it is a percentage, like "50 %."
  allow: ({ state, range: { from } }) => {
    const before = state.doc.textBetween(Math.max(0, from - 2), from)
    const after = state.doc.textBetween(from + 1, from + 2)
    if (/\d $/.test(before)) return /[\p{L}\p{N}]/u.test(after)
    return after !== ' '
  },
  pluginKey: new PluginKey('contract-mention'),
  items: async ({ query }) =>
    await searchContracts({
      term: query,
      filter: 'all',
      sort: 'score',
      limit: 5,
    }),
  render: makeMentionRender(MentionList),
}
