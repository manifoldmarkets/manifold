import { mergeAttributes } from '@tiptap/core'
import Mention from '@tiptap/extension-mention'
import Link from 'next/link'
import { matchManifoldMarketUrl } from 'common/util/manifold-url'
import { ContractMention as LoadedContractMention } from 'web/components/contract/contract-mention'
import { useContract } from 'web/hooks/use-contract'
import { isSitePath } from '../utils'
import { contractMentionSuggestion } from './contract-mention-suggestion'

const name = 'contract-mention-component'

// label is stored content. The editor writes the market's path on this site.
// A full URL of a market on this site is turned into its path, with the
// query and fragment it had (a link to one comment keeps pointing at it).
// Nothing else becomes a link.
const toMarketPath = (label: unknown) => {
  if (isSitePath(label)) return label
  const market =
    typeof label === 'string' ? matchManifoldMarketUrl(label) : null
  if (typeof label !== 'string' || !market) return undefined
  // matchManifoldMarketUrl has parsed this same string
  const { search, hash } = new URL(label.trim())
  const path = `/${market.username}/${market.slug}${search}${hash}`
  return isSitePath(path) ? path : undefined
}

const ContractMention = (attrs: { label?: unknown; id?: unknown }) => {
  const { label, id } = attrs
  const contract = useContract(typeof id === 'string' ? id : undefined)
  const path = toMarketPath(label)
  const shown = typeof label === 'string' && label ? label : undefined

  return (
    <span className="not-prose">
      {contract ? (
        <LoadedContractMention contract={contract} />
      ) : path && shown ? (
        <Link
          href={path}
          className="!text-primary-700 hover:bg-primary-100 rounded-sm"
        >
          {shown}
        </Link>
      ) : (
        shown ?? '[loading...]'
      )}
    </span>
  )
}

/**
 *  Mention extension that renders React. See:
 *  https://tiptap.dev/guide/custom-extensions#extend-existing-extensions
 *  https://tiptap.dev/guide/node-views/react#render-a-react-component
 */
export const DisplayContractMention = Mention.extend({
  name: 'contract-mention',
  parseHTML: () => [{ tag: name }, { tag: `a[data-type="${name}"]` }],
  renderHTML: ({ HTMLAttributes }) => [
    name,
    mergeAttributes(HTMLAttributes),
    0,
  ],

  renderReact: (attrs: { label?: unknown; id?: unknown }) => (
    <ContractMention label={attrs.label} id={attrs.id} />
  ),
}).configure({ suggestion: contractMentionSuggestion })
