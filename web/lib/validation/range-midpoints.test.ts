import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type ContractFormState,
  MISSING_MIDPOINTS,
  validateContractForm,
} from './contract-validation'

const form = {
  question: 'How many people come?',
  answers: ['0-10', '10-50', '50-100'],
  min: 0,
  max: 100,
  minString: '0',
  maxString: '100',
  closeDate: '2099-01-01',
  neverCloses: false,
  visibility: 'public',
  liquidityTier: 100,
} satisfies Omit<ContractFormState, 'outcomeType'>

test('numeric and date markets need one midpoint for each named range', () => {
  for (const outcomeType of ['MULTI_NUMERIC', 'DATE'] as const) {
    const errorFor = (midpoints: number[], answers = form.answers) =>
      validateContractForm({ ...form, outcomeType, answers, midpoints }).errors
        .answers
    assert.equal(errorFor([5, 30, 75]), undefined)
    assert.equal(errorFor([]), MISSING_MIDPOINTS)
    assert.equal(errorFor([5, 30]), MISSING_MIDPOINTS)
    // Left over from before a range was deleted
    assert.equal(errorFor([5, 30, 75], ['10-50', '50-100']), MISSING_MIDPOINTS)
    // A blank range isn't created, so it has no midpoint
    assert.equal(errorFor([5, 75], ['0-10', ' ', '50-100']), undefined)
  }
})
