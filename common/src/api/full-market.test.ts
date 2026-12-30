import { Contract } from 'common/contract'
import { toFullMarket } from './full-market'

const market = {
  id: 'm1',
  slug: 'will-it-snow',
  question: 'Will it snow?',
  creatorUsername: 'alice',
  outcomeType: 'BOUNTIED_QUESTION',
  mechanism: 'none',
  totalBounty: 100,
  bountyLeft: 40,
}

describe('toFullMarket', () => {
  it('gives the description as rich text and as plain text', () => {
    const description = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'In Paris.' }] },
      ],
    }
    const full = toFullMarket({ ...market, description } as unknown as Contract)
    expect(full.description).toEqual(description)
    expect(full.textDescription).toBe('In Paris.')
    expect(full).toMatchObject({ totalBounty: 100, bountyLeft: 40 })
  })

  it('keeps a plain text description as it is', () => {
    const contract = { ...market, description: 'In Paris.' }
    expect(toFullMarket(contract as unknown as Contract)).toMatchObject({
      description: 'In Paris.',
      textDescription: 'In Paris.',
    })
  })
})

// Every web page loads the API schema, and this file brings in the text editor.
it('keeps common/util/parse out of the API schema', () => {
  jest.isolateModules(() => {
    const loaded = jest.fn(() => ({}))
    jest.doMock('common/util/parse', loaded)
    expect(jest.requireActual('./schema').API).toBeDefined()
    expect(loaded).not.toHaveBeenCalled()
  })
})
